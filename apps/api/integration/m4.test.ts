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
  await root.bankImport.deleteMany(); await root.bankConnection.deleteMany(); await root.recurringTemplate.deleteMany(); await root.mutation.deleteMany();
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
  const occurrence = await write('POST', `/recurring/${template.id}/occurrences/confirm`, { dueDate: day });
  assert.equal(occurrence.statusCode, 201, occurrence.body);
  assert.equal(await root.transaction.count({ where: { accountId: account.id } }), 1);
  const connection = await root.bankConnection.create({ data: { householdId: 1, institution: 'Enable Banking Sandbox', countryCode: 'FI', consentUntil: new Date(Date.now() + 86_400_000), accounts: { create: { providerAccountUid: `mock-${randomUUID()}`, displayName: 'Synthetic checking', currency: 'EUR', accountId: account.id } } }, include: { accounts: true } });
  const sync1 = await write('POST', `/banks/${connection.id}/sync`, {}); assert.equal(sync1.statusCode, 200, sync1.body); assert.equal(sync1.json().imported, 1);
  const sync2 = await write('POST', `/banks/${connection.id}/sync`, {}); assert.equal(sync2.statusCode, 200, sync2.body); assert.equal(sync2.json().imported, 0);
  const imported = await root.bankImport.findFirst({ where: { connectionId: connection.id }, include: { transaction: true } });
  assert.ok(imported?.transaction); assert.equal(imported.status, 'IMPORTED'); assert.equal(imported.transaction.accountId, account.id);
  assert.equal(await root.transaction.count({ where: { accountId: account.id } }), 2);
});
