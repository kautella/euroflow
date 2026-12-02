import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaPg } from '@prisma/adapter-pg';
import { buildApp } from '../src/app.js';
import { deriveKey, fingerprint } from '../src/access/keys.js';
import { PrismaClient } from '../src/generated/prisma/client.js';

const origin = 'https://euroflow.example.test';
const secret = randomBytes(32);
function database(variable: string) {
  const connectionString = process.env[variable];
  if (!connectionString || new URL(connectionString).pathname !== '/euroflow_access_test') throw new Error(`${variable} must target a disposable euroflow_access_test database`);
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}
test('recurring previews require confirmation and bank sync imports are traceable and retry safe', { timeout: 90_000 }, async t => {
  const root = database('TEST_DB_ADMIN'); const db = database('TEST_DB_RUNTIME');
  const priorMode = process.env.EUROFLOW_BANK_MODE; process.env.EUROFLOW_BANK_MODE = 'mock';
  const app = buildApp(async () => { await db.$queryRaw`SELECT 1`; }, { db, origin, codeKey: deriveKey(secret, 'email-codes'), mailFailure: () => assert.fail('Unexpected mail failure') });
  t.after(async () => { if (priorMode === undefined) delete process.env.EUROFLOW_BANK_MODE; else process.env.EUROFLOW_BANK_MODE = priorMode; await app.close(); await Promise.all([db.$disconnect(), root.$disconnect()]); });
  await root.bankImport.deleteMany(); await root.bankConsentState.deleteMany(); await root.bankConnection.deleteMany(); await root.recurringTemplate.deleteMany(); await root.mutation.deleteMany();
  await root.household.upsert({ where: { id: 1 }, create: { id: 1, name: 'M4 household' }, update: { name: 'M4 household' } });
  const admin = await root.member.upsert({ where: { email: 'm4-admin@example.test' }, create: { email: 'm4-admin@example.test', role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1 }, update: { role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1 } });
  const token = randomBytes(32).toString('hex'); const session = await root.loginSession.create({ data: { memberId: admin.id, fingerprint: fingerprint(token), expiresAt: new Date(Date.now() + 3_600_000) } });
  function write(method: 'POST', path: string, body: object) { return app.inject({ method, url: `/api${path}`, payload: body, headers: { origin, cookie: `__Host-euroflow=${token}`, 'x-euroflow-session': session.id, 'content-type': 'application/json', 'x-idempotency-key': randomUUID() } }); }
  const accountResponse = await write('POST', '/accounts', { name: `M4 checking ${randomUUID()}`, type: 'CHECKING', currency: 'EUR', openingBalanceCents: 0 });
  assert.equal(accountResponse.statusCode, 201, accountResponse.body); const account = accountResponse.json();
  const day = new Date().toISOString().slice(0, 10);
  const templateResponse = await write('POST', '/recurring', { accountId: account.id, description: 'Synthetic rent', amountCents: -80_000, frequency: 'MONTHLY', nextDate: day });
  assert.equal(templateResponse.statusCode, 201, templateResponse.body); const template = templateResponse.json();
  const preview = await app.inject({ url: '/api/recurring', headers: { cookie: `__Host-euroflow=${token}` } });
  assert.equal(preview.statusCode, 200); assert.ok(preview.json().occurrences.length >= 1);
  assert.equal(await root.transaction.count({ where: { accountId: account.id } }), 0, 'preview must not create ledger entries');
  const anchored = await write('POST', '/recurring', { accountId: account.id, description: 'January month end', amountCents: -100, frequency: 'MONTHLY', nextDate: '2024-01-31' });
  assert.equal(anchored.statusCode, 201, anchored.body);
  const anchoredTemplate = anchored.json();
  const anchoredPreview = await app.inject({ url: '/api/recurring', headers: { cookie: `__Host-euroflow=${token}` } });
  const anchoredDates = anchoredPreview.json().occurrences.filter((item: { templateId: string }) => item.templateId === anchoredTemplate.id).map((item: { dueDate: string }) => item.dueDate);
  assert.ok(anchoredDates.includes('2024-02-29'));
  assert.ok(anchoredDates.includes('2024-03-31'), 'February clamp must not move the original day 31 anchor');
  assert.ok(anchoredDates.includes('2024-04-30'), 'short-month clamping recovers the anchor day in following months');
  const overdue = await write('POST', '/recurring', { accountId: account.id, description: 'Old weekly schedule', amountCents: -100, frequency: 'WEEKLY', nextDate: '2018-01-05' });
  assert.equal(overdue.statusCode, 201, overdue.body);
  const overdueTemplate = overdue.json();
  const overduePreview = await app.inject({ url: '/api/recurring', headers: { cookie: `__Host-euroflow=${token}` } });
  const overdueDates = overduePreview.json().occurrences.filter((item: { templateId: string }) => item.templateId === overdueTemplate.id);
  assert.ok(overdueDates.length > 120, 'old occurrences remain reviewable beyond the previous 120 occurrence cap');
  const occurrence = await write('POST', `/recurring/${template.id}/occurrences/confirm`, { dueDate: day });
  assert.equal(occurrence.statusCode, 201, occurrence.body);
  const duplicateOccurrence = await write('POST', `/recurring/${template.id}/occurrences/confirm`, { dueDate: day });
  assert.equal(duplicateOccurrence.statusCode, 409, duplicateOccurrence.body);
  assert.equal(await root.transaction.count({ where: { accountId: account.id } }), 1);
  const connect = await app.inject({ method: 'POST', url: '/api/banks/connect', payload: { name: 'Enable Banking Sandbox', country: 'PT' }, headers: { origin, cookie: `__Host-euroflow=${token}`, 'x-euroflow-session': session.id, 'content-type': 'application/json' } });
  assert.equal(connect.statusCode, 200, connect.body);
  const callback = new URL(connect.json().redirect);
  const returned = await app.inject({ url: callback.pathname + callback.search });
  assert.equal(returned.statusCode, 302);
  const continuation = new URL(returned.headers.location!, origin);
  const consentToken = new URLSearchParams(continuation.hash.split('?')[1]).get('consent'); assert.ok(consentToken);
  const completed = await write('POST', '/banks/continue', { token: consentToken! }); assert.equal(completed.statusCode, 200, completed.body);
  const connectionId = completed.json().connectionId as string;
  const connection = await root.bankConnection.findUniqueOrThrow({ where: { id: connectionId }, include: { accounts: true } });
  assert.equal(connection.accounts[0]?.identificationHash, 'mock-account-stable-eur');
  const mapped = await write('POST', '/banks/accounts/map', { connectionId, providerAccountUid: connection.accounts[0]!.providerAccountUid, accountId: account.id }); assert.equal(mapped.statusCode, 200, mapped.body);
  const sync1 = await write('POST', `/banks/${connection.id}/sync`, {}); assert.equal(sync1.statusCode, 200, sync1.body); assert.equal(sync1.json().imported, 1);
  const sync2 = await write('POST', `/banks/${connection.id}/sync`, {}); assert.equal(sync2.statusCode, 200, sync2.body); assert.equal(sync2.json().imported, 0);
  const imported = await root.bankImport.findFirst({ where: { connectionId: connection.id }, include: { transaction: true } });
  assert.ok(imported?.transaction); assert.equal(imported.status, 'IMPORTED'); assert.equal(imported.transaction.accountId, account.id);
  assert.equal(imported.signedAmountCents, -1234, 'debit sign is retained on the reviewable source record');
  assert.equal(await root.transaction.count({ where: { accountId: account.id } }), 2);

  const secondAccount = await write('POST', '/accounts', {
    name: `M4 savings ${randomUUID()}`, type: 'SAVINGS', currency: 'EUR',
  });
  assert.equal(secondAccount.statusCode, 201, secondAccount.body);
  const omitted = await root.bankAccountMap.create({ data: {
    connectionId, identificationHash: 'previous-savings', providerAccountUid: 'previous-savings-uid',
    displayName: 'Synthetic savings', currency: 'EUR',
  } });
  const mapSavings = (accountId: string) => write('POST', '/banks/accounts/map', {
    connectionId, providerAccountUid: omitted.providerAccountUid, accountId,
  });
  const conflict = await mapSavings(account.id);
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal(conflict.json().error, 'account_already_mapped');
  assert.equal((await mapSavings(secondAccount.json().id)).statusCode, 200);

  await root.bankConnection.update({ where: { id: connectionId }, data: { status: 'RENEWAL_REQUIRED' } });
  const oldUid = connection.accounts[0]!.providerAccountUid;
  const renewStart = await app.inject({ method: 'POST', url: '/api/banks/connect', payload: { name: connection.institution, country: connection.countryCode, connectionId }, headers: { origin, cookie: `__Host-euroflow=${token}`, 'x-euroflow-session': session.id, 'content-type': 'application/json' } });
  assert.equal(renewStart.statusCode, 200, renewStart.body);
  const renewalCallback = new URL(renewStart.json().redirect);
  const renewalReturn = await app.inject({ url: renewalCallback.pathname + renewalCallback.search });
  const renewalLocation = new URL(renewalReturn.headers.location!, origin);
  const renewalToken = new URLSearchParams(renewalLocation.hash.split('?')[1]).get('consent'); assert.ok(renewalToken);
  const renewalComplete = await write('POST', '/banks/continue', { token: renewalToken! }); assert.equal(renewalComplete.statusCode, 200, renewalComplete.body);
  const renewed = await root.bankAccountMap.findFirstOrThrow({ where: { connectionId, identificationHash: 'mock-account-stable-eur' } });
  assert.notEqual(renewed.providerAccountUid, oldUid, 'renewal receives a session-specific account UID');
  assert.equal(renewed.accountId, account.id, 'stable provider identity carries the explicit ledger mapping forward');
  assert.equal(await root.bankAccountMap.count({ where: { id: omitted.id } }), 0,
    'the renewed account list excludes mappings omitted from the new consent');
  const postRenewalSync = await write('POST', `/banks/${connectionId}/sync`, {}); assert.equal(postRenewalSync.statusCode, 200, postRenewalSync.body); assert.equal(postRenewalSync.json().imported, 0);
  assert.equal(await root.bankImport.count({ where: { connectionId } }), 1, 'reconsent does not duplicate stable provider activity');
  const bankView = await app.inject({ url: '/api/banks', headers: { cookie: `__Host-euroflow=${token}` } });
  const visibleAccounts = bankView.json().connections.find((item: { id: string }) => item.id === connectionId).accounts;
  assert.deepEqual(Object.keys(visibleAccounts[0]).sort(), ['account', 'accountId', 'currency', 'displayName', 'providerAccountUid']);

  const extraAccounts = await root.account.createManyAndReturn({ data: Array.from({ length: 20 }, (_, i) => ({
    name: `Synthetic mapped account ${i} ${randomUUID()}`, type: 'SAVINGS' as const, currency: 'EUR',
  })) });
  await root.bankAccountMap.createMany({ data: extraAccounts.map(account => ({
    connectionId, identificationHash: account.id, providerAccountUid: account.id,
    displayName: account.name, currency: 'EUR', accountId: account.id,
  })) });
  const allAccountsSync = await write('POST', `/banks/${connectionId}/sync`, {});
  assert.equal(allAccountsSync.statusCode, 200, allAccountsSync.body);
  assert.equal(await root.bankImport.count({ where: { connectionId } }), 21);

  const lockedAccountResponse = await write('POST', '/accounts', { name: `Locked import ${randomUUID()}`, type: 'CHECKING', currency: 'EUR', openingBalanceCents: 0 });
  const lockedAccount = lockedAccountResponse.json();
  const statement = await write('POST', '/reconciliations', { accountId: lockedAccount.id, statementDate: day, statementBalanceCents: 0 }); assert.equal(statement.statusCode, 201, statement.body);
  const lockedUid = `locked-${randomUUID()}`;
  const lockedConnection = await root.bankConnection.create({ data: { householdId: 1, institution: 'Enable Banking Sandbox', countryCode: 'PT', consentUntil: new Date(Date.now() + 86_400_000), accounts: { create: { providerAccountUid: lockedUid, identificationHash: lockedUid, displayName: 'Locked synthetic account', currency: 'EUR', accountId: lockedAccount.id } } } });
  const lockedSync = await write('POST', `/banks/${lockedConnection.id}/sync`, {}); assert.equal(lockedSync.statusCode, 200, lockedSync.body); assert.equal(lockedSync.json().needsReview, 1);
  assert.equal(await root.transaction.count({ where: { accountId: lockedAccount.id } }), 0);
  const held = await root.bankImport.findFirst({ where: { connectionId: lockedConnection.id } }); assert.equal(held?.issue, 'LOCKED_STATEMENT'); assert.equal(held?.signedAmountCents, -1234);
});
