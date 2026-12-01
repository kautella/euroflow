import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PrismaPg } from '@prisma/adapter-pg';
import { buildApp } from '../src/app.js';
import { deriveKey, fingerprint } from '../src/access/keys.js';
import { PrismaClient } from '../src/generated/prisma/client.js';

const origin = 'https://euroflow.example.test';
const key = randomBytes(32);

function database(variable: string) {
  const connectionString = process.env[variable];
  if (!connectionString || new URL(connectionString).pathname !== '/euroflow_access_test') {
    throw new Error(`${variable} must target a disposable euroflow_access_test database`);
  }
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}

function writeKey() {
  return randomUUID();
}

test('ledger accounts, payees, transactions, transfers and reconciliation', { timeout: 90_000 }, async t => {
  const adminDb = database('TEST_DB_ADMIN');
  const db = database('TEST_DB_RUNTIME');
  const app = buildApp(async () => { await db.$queryRaw`SELECT 1`; }, {
    db, origin, codeKey: deriveKey(key, 'email-codes'), mailFailure: () => assert.fail('Unexpected mail failure'),
  });
  t.after(async () => {
    await app.close();
    await Promise.all([db.$disconnect(), adminDb.$disconnect()]);
  });

  // Start this file from a clean ledger even when the identity suite ran first.
  await adminDb.mutation.deleteMany();
  await adminDb.transactionSplit.deleteMany();
  await adminDb.transaction.deleteMany();
  await adminDb.transfer.deleteMany();
  await adminDb.reconciliation.deleteMany();
  await adminDb.account.deleteMany();
  await adminDb.payee.deleteMany();
  await adminDb.household.upsert({
    where: { id: 1 }, create: { id: 1, name: 'Ledger household' }, update: { name: 'Ledger household' },
  });

  const admin = await adminDb.member.upsert({
    where: { email: 'ledger-admin@example.test' },
    create: {
      email: 'ledger-admin@example.test', role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1,
    },
    update: { role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1 },
  });
  const member = await adminDb.member.upsert({
    where: { email: 'ledger-member@example.test' },
    create: {
      email: 'ledger-member@example.test', role: 'MEMBER', enabled: true, emailVerified: true, householdId: 1,
    },
    update: { role: 'MEMBER', enabled: true, emailVerified: true, householdId: 1 },
  });

  const secondAdmin = await adminDb.member.upsert({
    where: { email: 'ledger-second-admin@example.test' },
    create: {
      email: 'ledger-second-admin@example.test', role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1,
    },
    update: { role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1 },
  });

  async function sessionFor(memberId: string) {
    const token = randomBytes(32).toString('hex');
    const session = await adminDb.loginSession.create({
      data: { memberId, fingerprint: fingerprint(token), expiresAt: new Date(Date.now() + 3_600_000) },
    });
    return { cookie: `__Host-euroflow=${token}`, id: session.id };
  }
  const adminAuth = await sessionFor(admin.id);
  const memberAuth = await sessionFor(member.id);
  const secondAdminAuth = await sessionFor(secondAdmin.id);

  function get(url: string, cookie = adminAuth.cookie) {
    return app.inject({ url: '/api' + url, headers: { cookie } });
  }
  function write(method: 'POST' | 'PATCH' | 'DELETE', url: string, idempotency: string | undefined,
    body: object | undefined, cookie = adminAuth.cookie, session = adminAuth.id) {
    return app.inject({
      method,
      url: '/api' + url,
      payload: body,
      headers: {
        origin,
        cookie,
        ...(session ? { 'x-euroflow-session': session } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(idempotency ? { 'x-idempotency-key': idempotency } : {}),
      },
    });
  }
  function created(response: Awaited<ReturnType<typeof write>>) {
    assert.equal(response.statusCode, 201, response.body);
    return response.json();
  }
  async function account(id: string) {
    const response = await get(`/accounts/${id}`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  }

  const contract = await get('/openapi.json');
  assert.equal(contract.statusCode, 200);
  assert.ok(contract.json().paths['/api/accounts']);
  assert.ok(contract.json().paths['/api/transactions']);
  assert.ok(contract.json().paths['/api/transfers']);
  assert.ok(contract.json().paths['/api/reconciliations']);

  // Reads are shared with members; writes require an administrator and the
  // session the tab rendered with.
  assert.equal((await get('/accounts', '')).statusCode, 401);
  assert.equal((await get('/accounts', memberAuth.cookie)).statusCode, 200);
  const forbidden = await write('POST', '/accounts', writeKey(), {
    name: 'Member account', type: 'CASH', currency: 'EUR',
  }, memberAuth.cookie, memberAuth.id);
  assert.equal(forbidden.statusCode, 403);
  assert.equal(forbidden.json().error, 'admin_required');
  const unbound = await app.inject({
    method: 'POST', url: '/api/payees', payload: { name: 'Unbound' },
    headers: { origin, cookie: adminAuth.cookie, 'content-type': 'application/json', 'x-idempotency-key': writeKey() },
  });
  assert.equal(unbound.statusCode, 409);
  assert.equal(unbound.json().error, 'session_mismatch');

  const missingKey = await write('POST', '/accounts', undefined, {
    name: 'No retry key', type: 'CASH', currency: 'EUR',
  });
  assert.equal(missingKey.statusCode, 400);
  assert.equal(missingKey.json().error, 'idempotency_key_required');

  const checkingBody = {
    name: 'Everyday checking', type: 'CHECKING', currency: 'EUR', openingBalanceCents: 100_000,
  };
  const createCheckingKey = writeKey();
  const checking = created(await write('POST', '/accounts', createCheckingKey, checkingBody));
  assert.equal(checking.balanceCents, 100_000);
  assert.equal(checking.clearedBalanceCents, 100_000);
  const replayed = await write('POST', '/accounts', createCheckingKey, checkingBody);
  assert.equal(replayed.statusCode, 201);
  assert.deepEqual(replayed.json(), checking);
  const renewedAdmin = await sessionFor(admin.id);
  const renewedReplay = await write('POST', '/accounts', createCheckingKey, checkingBody,
    renewedAdmin.cookie, renewedAdmin.id);
  assert.equal(renewedReplay.statusCode, 201);
  assert.deepEqual(renewedReplay.json(), checking);
  const conflicting = await write('POST', '/accounts', createCheckingKey, { ...checkingBody, name: 'Other' });
  assert.equal(conflicting.statusCode, 409);
  assert.equal(conflicting.json().error, 'idempotency_conflict');
  const invalidCurrency = await write('POST', '/accounts', writeKey(), {
    name: 'Lowercase', type: 'CASH', currency: 'eur',
  });
  assert.equal(invalidCurrency.statusCode, 400);
  assert.equal(invalidCurrency.json().error, 'invalid_input');

  const renamed = await write('PATCH', `/accounts/${checking.id}`, writeKey(), {
    version: checking.version, name: 'Household checking',
  });
  assert.equal(renamed.statusCode, 200);
  assert.equal(renamed.json().version, checking.version + 1);
  const stale = await write('PATCH', `/accounts/${checking.id}`, writeKey(), {
    version: checking.version, name: 'Stale rename',
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error, 'stale_record');
  assert.equal(stale.json().version, checking.version + 1);

  const version = renamed.json().version as number;
  const concurrent = await Promise.all([
    write('PATCH', `/accounts/${checking.id}`, writeKey(), { version, name: 'Concurrent A' }),
    write('PATCH', `/accounts/${checking.id}`, writeKey(), { version, name: 'Concurrent B' }),
  ]);
  assert.deepEqual(concurrent.map(response => response.statusCode).sort(), [200, 409]);

  const landlord = created(await write('POST', '/payees', writeKey(), { name: 'Landlord' }));
  const grocer = created(await write('POST', '/payees', writeKey(), { name: 'Grocer' }));
  const duplicatePayee = await write('POST', '/payees', writeKey(), { name: 'Landlord' });
  assert.equal(duplicatePayee.statusCode, 409);
  assert.equal(duplicatePayee.json().error, 'payee_exists');
  const createPayeeRace = await Promise.all([
    write('POST', '/payees', writeKey(), { name: 'Concurrent payee' }),
    write('POST', '/payees', writeKey(), { name: 'Concurrent payee' }, secondAdminAuth.cookie, secondAdminAuth.id),
  ]);
  assert.deepEqual(createPayeeRace.map(response => response.statusCode).sort(), [201, 409]);
  assert.equal(createPayeeRace.find(response => response.statusCode === 409)!.json().error, 'payee_exists');
  const firstRename = created(await write('POST', '/payees', writeKey(), { name: 'First rename candidate' }));
  const secondRename = created(await write('POST', '/payees', writeKey(), { name: 'Second rename candidate' }));
  const renamePayeeRace = await Promise.all([firstRename, secondRename].map((payee, index) => {
    const auth = index === 0 ? adminAuth : secondAdminAuth;
    return write('PATCH', `/payees/${payee.id}`, writeKey(), { version: payee.version, name: 'Same new name' },
      auth.cookie, auth.id);
  }));
  assert.deepEqual(renamePayeeRace.map(response => response.statusCode).sort(), [200, 409]);
  assert.equal(renamePayeeRace.find(response => response.statusCode === 409)!.json().error, 'payee_exists');
  const stalePayee = await write('PATCH', `/payees/${grocer.id}`, writeKey(), {
    version: grocer.version + 3, name: 'Grocer stale',
  });
  assert.equal(stalePayee.statusCode, 409);
  assert.equal(stalePayee.json().error, 'stale_record');
  const payeeRace = await Promise.all([
    write('PATCH', `/payees/${grocer.id}`, writeKey(), { version: grocer.version, name: 'Grocer A' }),
    write('PATCH', `/payees/${grocer.id}`, writeKey(), { version: grocer.version, name: 'Grocer B' }),
  ]);
  assert.deepEqual(payeeRace.map(response => response.statusCode).sort(), [200, 409]);
  assert.equal((await get('/payees', memberAuth.cookie)).statusCode, 200);

  const rent = created(await write('POST', '/transactions', writeKey(), {
    accountId: checking.id, date: '2026-11-02', amountCents: -2_500, payeeId: landlord.id, memo: 'Rent',
  }));
  assert.equal(rent.amountCents, -2_500);
  const split = created(await write('POST', '/transactions', writeKey(), {
    accountId: checking.id,
    date: '2026-11-03',
    amountCents: -10_000,
    memo: 'Shared shop',
    splits: [
      { amountCents: -6_000, payeeId: grocer.id, memo: 'Food' },
      { amountCents: -4_000, payeeId: landlord.id, memo: 'Household' },
    ],
  }));
  assert.equal(split.splits.length, 2);
  assert.equal(split.splits[0].amountCents + split.splits[1].amountCents, split.amountCents);

  const unbalanced = await write('POST', '/transactions', writeKey(), {
    accountId: checking.id,
    date: '2026-11-04',
    amountCents: -10_000,
    splits: [{ amountCents: -6_000 }, { amountCents: -3_000 }],
  });
  assert.equal(unbalanced.statusCode, 400);
  assert.equal(unbalanced.json().error, 'splits_mismatch');
  assert.equal(unbalanced.json().differenceCents, -1_000);

  const afterEntries = await account(checking.id);
  assert.equal(afterEntries.account.balanceCents, 87_500);
  assert.equal(afterEntries.entries.length, 2);
  assert.equal(afterEntries.entries.find((entry: { id: string }) => entry.id === split.id).splits.length, 2);

  const editedRent = await write('PATCH', `/transactions/${rent.id}`, writeKey(), {
    version: rent.version, amountCents: -3_000, memo: 'Rent revised',
  });
  assert.equal(editedRent.statusCode, 200);
  assert.equal(editedRent.json().amountCents, -3_000);
  assert.equal(editedRent.json().version, rent.version + 1);
  const staleRent = await write('PATCH', `/transactions/${rent.id}`, writeKey(), {
    version: rent.version, amountCents: -3_500,
  });
  assert.equal(staleRent.statusCode, 409);
  assert.equal(staleRent.json().error, 'stale_record');

  const temporary = created(await write('POST', '/transactions', writeKey(), {
    accountId: checking.id, date: '2026-11-04', amountCents: -700, memo: 'Temporary',
  }));
  assert.equal((await write('DELETE', `/transactions/${temporary.id}`, writeKey(), {
    version: temporary.version + 1,
  })).json().error, 'stale_record');
  const deleteKey = writeKey();
  assert.equal((await write('DELETE', `/transactions/${temporary.id}`, deleteKey, {
    version: temporary.version,
  })).statusCode, 204);
  assert.equal((await write('DELETE', `/transactions/${temporary.id}`, deleteKey, {
    version: temporary.version,
  })).statusCode, 204);

  const savings = created(await write('POST', '/accounts', writeKey(), {
    name: 'Savings', type: 'SAVINGS', currency: 'EUR', openingBalanceCents: 0,
  }));
  assert.equal((await write('POST', '/accounts', writeKey(), {
    name: 'Dollars', type: 'CASH', currency: 'USD', openingBalanceCents: 0,
  })).json().error, 'invalid_input');

  const transfer = created(await write('POST', '/transfers', writeKey(), {
    fromAccountId: checking.id, toAccountId: savings.id, date: '2026-11-20', amountCents: 5_000,
    memo: 'Move to savings', cleared: true,
  }));
  assert.equal(transfer.entries.length, 2);
  assert.deepEqual(transfer.entries.map((entry: { amountCents: number }) => entry.amountCents).sort((a: number, b: number) => a - b), [-5_000, 5_000]);
  assert.ok(transfer.entries.every((entry: { transferId: string }) => entry.transferId === transfer.id));
  assert.equal((await account(checking.id)).account.balanceCents, 82_000);
  assert.equal((await account(savings.id)).account.balanceCents, 5_000);

  const transferEdit = await write('PATCH', `/transfers/${transfer.id}`, writeKey(), {
    version: transfer.version, amountCents: 6_000, memo: 'Move more',
  });
  assert.equal(transferEdit.statusCode, 200);
  assert.deepEqual(transferEdit.json().entries.map((entry: { amountCents: number }) => entry.amountCents)
    .sort((a: number, b: number) => a - b), [-6_000, 6_000]);
  assert.equal((await account(checking.id)).account.balanceCents, 81_000);
  assert.equal((await account(savings.id)).account.balanceCents, 6_000);

  const transferVersion = transferEdit.json().version as number;
  const transferRace = await Promise.all([
    write('PATCH', `/transfers/${transfer.id}`, writeKey(), { version: transferVersion, amountCents: 7_000 }),
    write('PATCH', `/transfers/${transfer.id}`, writeKey(), { version: transferVersion, amountCents: 8_000 }),
  ]);
  assert.deepEqual(transferRace.map(response => response.statusCode).sort(), [200, 409]);
  const winner = transferRace.find(response => response.statusCode === 200)!.json();
  assert.equal((await write('DELETE', `/transfers/${transfer.id}`, writeKey(), {
    version: winner.version + 1,
  })).json().error, 'stale_record');
  const transferDeleteKey = writeKey();
  assert.equal((await write('DELETE', `/transfers/${transfer.id}`, transferDeleteKey, {
    version: winner.version,
  })).statusCode, 204);
  assert.equal((await write('DELETE', `/transfers/${transfer.id}`, transferDeleteKey, {
    version: winner.version,
  })).statusCode, 204);
  assert.equal((await account(checking.id)).account.balanceCents, 87_000);
  assert.equal((await account(savings.id)).account.balanceCents, 0);
  assert.equal((await account(savings.id)).entries.length, 0);

  assert.equal((await write('POST', '/transfers', writeKey(), {
    fromAccountId: checking.id, toAccountId: checking.id, date: '2026-11-21', amountCents: 100,
  })).json().error, 'transfer_accounts');

  const liveChecking = (await get('/accounts')).json()
    .find((item: { id: string }) => item.id === checking.id);
  assert.equal((await write('DELETE', `/accounts/${checking.id}`, writeKey(), {
    version: liveChecking.version,
  })).json().error, 'account_in_use');
  assert.equal((await write('PATCH', `/accounts/${checking.id}`, writeKey(), {
    version: liveChecking.version, currency: 'USD',
  })).json().error, 'invalid_input');

  // Only one household can exist; foreign rows are rejected by storage.
  await assert.rejects(() => adminDb.household.create({ data: { id: 2, name: 'Second household' } }));
  await assert.rejects(() => adminDb.account.create({
    data: { householdId: 2, name: 'Foreign', type: 'CASH', currency: 'EUR' },
  }));

  const reconcileAccount = created(await write('POST', '/accounts', writeKey(), {
    name: 'Statement account', type: 'CHECKING', currency: 'EUR', openingBalanceCents: 10_000,
  }));
  const beforeStatement = created(await write('POST', '/transactions', writeKey(), {
    accountId: reconcileAccount.id, date: '2026-11-05', amountCents: 5_000, payeeId: grocer.id, cleared: true,
  }));
  const uncleared = created(await write('POST', '/transactions', writeKey(), {
    accountId: reconcileAccount.id, date: '2026-11-06', amountCents: 3_000, memo: 'Not on statement',
  }));
  const afterStatement = created(await write('POST', '/transactions', writeKey(), {
    accountId: reconcileAccount.id, date: '2026-12-05', amountCents: 2_000, memo: 'Later', cleared: true,
  }));

  const mismatch = await write('POST', '/reconciliations', writeKey(), {
    accountId: reconcileAccount.id, statementDate: '2026-11-30', statementBalanceCents: 15_001,
  });
  assert.equal(mismatch.statusCode, 409);
  assert.equal(mismatch.json().error, 'reconciliation_mismatch');
  assert.equal(mismatch.json().differenceCents, 1);
  assert.equal(mismatch.json().clearedBalanceCents, 15_000);

  const first = created(await write('POST', '/reconciliations', writeKey(), {
    accountId: reconcileAccount.id, statementDate: '2026-11-30', statementBalanceCents: 15_000,
  }));
  assert.equal(first.status, 'LOCKED');
  assert.equal(first.lockedEntryCount, 1);
  let detail = await account(reconcileAccount.id);
  const lockedBefore = detail.entries.find((entry: { id: string }) => entry.id === beforeStatement.id);
  assert.equal(lockedBefore.locked, true);
  assert.equal(lockedBefore.reconciliationId, first.id);
  assert.equal(detail.entries.find((entry: { id: string }) => entry.id === uncleared.id).locked, false);
  assert.equal(detail.entries.find((entry: { id: string }) => entry.id === afterStatement.id).locked, false);
  assert.equal((await write('PATCH', `/transactions/${beforeStatement.id}`, writeKey(), {
    version: lockedBefore.version, amountCents: 6_000,
  })).json().error, 'entry_locked');
  assert.equal((await write('DELETE', `/transactions/${beforeStatement.id}`, writeKey(), {
    version: lockedBefore.version,
  })).json().error, 'entry_locked');

  const closedDate = '2026-11-30';
  assert.equal((await write('POST', '/transactions', writeKey(), {
    accountId: reconcileAccount.id, date: closedDate, amountCents: 1, cleared: true,
  })).json().error, 'statement_locked');
  assert.equal((await write('PATCH', `/transactions/${uncleared.id}`, writeKey(), {
    version: uncleared.version, cleared: true,
  })).json().error, 'statement_locked');
  assert.equal((await write('PATCH', `/transactions/${afterStatement.id}`, writeKey(), {
    version: afterStatement.version, date: closedDate,
  })).json().error, 'statement_locked');
  assert.equal((await write('POST', `/accounts/${reconcileAccount.id}/adjustments`, writeKey(), {
    date: closedDate, amountCents: 1, memo: 'Backdated correction',
  })).json().error, 'statement_locked');
  assert.equal((await write('POST', `/accounts/${reconcileAccount.id}/adjustments`, writeKey(), {
    date: '2026-12-01', amountCents: 1, memo: '   ',
  })).json().error, 'invalid_input');
  assert.equal((await write('POST', '/transfers', writeKey(), {
    fromAccountId: savings.id, toAccountId: reconcileAccount.id, date: closedDate, amountCents: 1,
    fromCleared: true, toCleared: true,
  })).json().error, 'statement_locked');
  assert.equal((await account(savings.id)).entries.length, 0);
  assert.equal((await account(reconcileAccount.id)).account.clearedBalanceCents, 17_000);

  const order = await write('POST', '/reconciliations', writeKey(), {
    accountId: reconcileAccount.id, statementDate: '2026-11-30', statementBalanceCents: 15_000,
  });
  assert.equal(order.statusCode, 409);
  assert.equal(order.json().error, 'reconciliation_order');
  assert.equal(order.json().latestStatementDate, '2026-11-30');

  const laterMismatch = await write('POST', '/reconciliations', writeKey(), {
    accountId: reconcileAccount.id, statementDate: '2026-12-31', statementBalanceCents: 17_001,
  });
  assert.equal(laterMismatch.statusCode, 409);
  assert.equal(laterMismatch.json().differenceCents, 1);
  assert.equal(laterMismatch.json().clearedBalanceCents, 17_000);

  const adjustment = created(await write('POST', `/accounts/${reconcileAccount.id}/adjustments`, writeKey(), {
    date: '2026-12-31', amountCents: 1, memo: 'Bank interest correction',
  }));
  assert.equal(adjustment.kind, 'ADJUSTMENT');
  assert.equal(adjustment.cleared, true);
  assert.ok(await adminDb.auditEntry.findFirst({
    where: { actorId: admin.id, event: 'ledger.adjustment', target: adjustment.id },
  }));

  const second = created(await write('POST', '/reconciliations', writeKey(), {
    accountId: reconcileAccount.id, statementDate: '2026-12-31', statementBalanceCents: 17_001,
  }));
  assert.equal(second.lockedEntryCount, 2);
  detail = await account(reconcileAccount.id);
  const lockedAfter = detail.entries.find((entry: { id: string }) => entry.id === afterStatement.id);
  assert.equal(lockedAfter.locked, true);
  assert.equal(detail.entries.find((entry: { id: string }) => entry.id === adjustment.id).locked, true);

  const reopenEarlier = await write('POST', `/reconciliations/${first.id}/reopen`, writeKey(), {
    version: first.version,
  });
  assert.equal(reopenEarlier.statusCode, 409);
  assert.equal(reopenEarlier.json().error, 'reopen_order');
  assert.equal(reopenEarlier.json().latestStatementDate, '2026-12-31');
  assert.equal((await account(reconcileAccount.id)).reconciliations.find(
    (record: { id: string }) => record.id === first.id).status, 'LOCKED');

  const reopened = await write('POST', `/reconciliations/${second.id}/reopen`, writeKey(), {
    version: second.version,
  });
  assert.equal(reopened.statusCode, 200);
  assert.equal(reopened.json().status, 'REOPENED');
  const reopenedAgain = await write('POST', `/reconciliations/${second.id}/reopen`, writeKey(), {
    version: reopened.json().version,
  });
  assert.equal(reopenedAgain.statusCode, 409);
  assert.equal(reopenedAgain.json().error, 'already_reopened');

  detail = await account(reconcileAccount.id);
  const unlockedAfter = detail.entries.find((entry: { id: string }) => entry.id === afterStatement.id);
  assert.equal(unlockedAfter.locked, false);
  assert.equal(unlockedAfter.reconciliationId, null);
  const revived = await write('PATCH', `/transactions/${afterStatement.id}`, writeKey(), {
    version: unlockedAfter.version, memo: 'Later, corrected',
  });
  assert.equal(revived.statusCode, 200);
  const corrected = created(await write('POST', '/reconciliations', writeKey(), {
    accountId: reconcileAccount.id, statementDate: '2026-12-31', statementBalanceCents: 17_001,
  }));
  assert.equal(corrected.status, 'LOCKED');

  const fixtures = [];
  for (const name of ['Sending', 'Receiving', 'Alternate sending', 'Alternate receiving']) {
    fixtures.push(created(await write('POST', '/accounts', writeKey(), { name, type: 'CHECKING', currency: 'EUR' })));
  }
  const [sender, recipient, alternateSender, alternateRecipient] = fixtures;
  const upcoming = '2027-01-31';
  const nextMonth = '2027-02-01';
  const createTransfer = async (fromAccountId: string, toAccountId: string, fromCleared = false, toDate?: string) =>
    created(await write('POST', '/transfers', writeKey(), {
      fromAccountId, toAccountId, date: upcoming, amountCents: 100, fromCleared, toCleared: false, toDate,
    }));
  const paired = await createTransfer(sender.id, recipient.id, true);
  const reversePair = await createTransfer(alternateSender.id, alternateRecipient.id, false, nextMonth);
  assert.equal(reversePair.fromDate, upcoming);
  assert.equal(reversePair.toDate, nextMonth);
  const pairChanges = await Promise.all([
    write('PATCH', `/transfers/${paired.id}`, writeKey(), {
      version: paired.version, fromAccountId: alternateSender.id, toAccountId: alternateRecipient.id,
    }),
    write('PATCH', `/transfers/${reversePair.id}`, writeKey(), {
      version: reversePair.version, fromAccountId: sender.id, toAccountId: recipient.id,
    }, secondAdminAuth.cookie, secondAdminAuth.id),
  ]);
  assert.deepEqual(pairChanges.map(response => response.statusCode), [200, 200]);
  const moved = pairChanges[0].json();
  assert.equal(moved.fromCleared, true);
  assert.equal(moved.toCleared, false);
  assert.equal((await account(alternateSender.id)).account.clearedBalanceCents, -100);
  assert.equal((await account(alternateRecipient.id)).account.clearedBalanceCents, 0);
  const lockSent = created(await write('POST', '/reconciliations', writeKey(), {
    accountId: alternateSender.id, statementDate: upcoming, statementBalanceCents: -100,
  }));
  assert.equal(lockSent.lockedEntryCount, 1);
  const lockReceivedJanuary = created(await write('POST', '/reconciliations', writeKey(), {
    accountId: alternateRecipient.id, statementDate: upcoming, statementBalanceCents: 0,
  }));
  assert.equal(lockReceivedJanuary.lockedEntryCount, 0);
  const senderBefore = (await account(alternateSender.id)).entries[0];
  assert.equal((await write('PATCH', `/transfers/${moved.id}`, writeKey(), {
    version: moved.version, amountCents: 200,
  })).json().error, 'entry_locked');
  assert.equal((await write('DELETE', `/transfers/${moved.id}`, writeKey(), {
    version: moved.version,
  })).json().error, 'entry_locked');
  assert.equal((await write('PATCH', `/transfers/${moved.id}`, writeKey(), {
    version: moved.version, toCleared: true,
  })).json().error, 'statement_locked');
  assert.equal((await write('PATCH', `/transfers/${moved.id}`, writeKey(), {
    version: moved.version, fromDate: nextMonth,
  })).json().error, 'entry_locked');
  const clearedReceived = await write('PATCH', `/transfers/${moved.id}`, writeKey(), {
    version: moved.version, toDate: nextMonth, toCleared: true,
  });
  assert.equal(clearedReceived.statusCode, 200, clearedReceived.body);
  assert.equal(clearedReceived.json().fromLocked, true);
  assert.equal(clearedReceived.json().toCleared, true);
  assert.equal(clearedReceived.json().fromDate, upcoming);
  assert.equal(clearedReceived.json().toDate, nextMonth);
  const senderAfter = (await account(alternateSender.id)).entries[0];
  assert.equal(senderAfter.version, senderBefore.version);
  assert.equal(senderAfter.date, upcoming);
  assert.equal(senderAfter.reconciliationId, lockSent.id);
  assert.equal((await account(alternateSender.id)).account.clearedBalanceCents, -100);
  assert.equal((await account(alternateRecipient.id)).account.clearedBalanceCents, 100);
  const lockReceivedFebruary = created(await write('POST', '/reconciliations', writeKey(), {
    accountId: alternateRecipient.id, statementDate: nextMonth, statementBalanceCents: 100,
  }));
  assert.equal(lockReceivedFebruary.lockedEntryCount, 1);
  const outstanding = pairChanges[1].json();
  assert.equal(outstanding.toDate, nextMonth);
  assert.equal((await write('PATCH', `/transfers/${outstanding.id}`, writeKey(), {
    version: outstanding.version, fromAccountId: alternateSender.id, fromCleared: true,
  })).json().error, 'statement_locked');
  assert.equal((await account(sender.id)).account.balanceCents, -100);

  const reconciledAccount = (await get('/accounts')).json()
    .find((item: { id: string }) => item.id === reconcileAccount.id);
  assert.equal((await write('PATCH', `/accounts/${reconcileAccount.id}`, writeKey(), {
    version: reconciledAccount.version, openingBalanceCents: 20_000,
  })).json().error, 'account_reconciled');

  const confirmedKey = writeKey();
  const confirmedBody = { name: 'Write before demotion' };
  created(await write('POST', '/payees', confirmedKey, confirmedBody, secondAdminAuth.cookie, secondAdminAuth.id));
  const blockedKey = writeKey();
  const blockedBody = { name: 'Write after demotion' };
  const { queuedWrite, waitedForRevocation } = await adminDb.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await tx.member.update({ where: { id: secondAdmin.id }, data: { role: 'MEMBER' } });
    let completed = false;
    const response = write('POST', '/payees', blockedKey, blockedBody, secondAdminAuth.cookie, secondAdminAuth.id)
      .finally(() => { completed = true; });
    const deadline = Date.now() + 2_000;
    while (!completed && Date.now() < deadline) {
      const [{ blocked }] = await adminDb.$queryRaw<{ blocked: boolean }[]>`
        SELECT EXISTS (
          SELECT FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))
        ) AS blocked`;
      if (blocked) return { queuedWrite: response, waitedForRevocation: true };
      await delay(10);
    }
    return { queuedWrite: response, waitedForRevocation: false };
  });
  const denied = await queuedWrite;
  assert.equal(waitedForRevocation, true);
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().error, 'admin_required');
  assert.equal(await adminDb.payee.count({ where: { name: blockedBody.name } }), 0);
  assert.equal(await adminDb.mutation.count({ where: { key: blockedKey } }), 0);
  const deniedReplay = await write('POST', '/payees', confirmedKey, confirmedBody,
    secondAdminAuth.cookie, secondAdminAuth.id);
  assert.equal(deniedReplay.statusCode, 403);
  assert.equal(deniedReplay.json().error, 'admin_required');

  const events = new Set((await adminDb.auditEntry.findMany({ where: { actorId: admin.id } }))
    .map(entry => entry.event));
  for (const event of [
    'account.created', 'account.updated', 'payee.created', 'transaction.created', 'transaction.updated',
    'transaction.deleted', 'transfer.created', 'transfer.updated', 'transfer.deleted',
    'reconciliation.locked', 'reconciliation.reopened', 'ledger.adjustment',
  ]) {
    assert.ok(events.has(event), `expected ${event} in the audit trail`);
  }
  assert.equal(await adminDb.mutation.count({ where: { actorId: admin.id } }) > 0, true);
});
