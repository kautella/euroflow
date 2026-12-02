import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaPg } from '@prisma/adapter-pg';
import { buildApp } from '../src/app.js';
import { deriveKey, fingerprint } from '../src/access/keys.js';
import { secretStore } from '../src/access/secrets.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type { AiClient, AiTransaction, AiCategory } from '../src/ai/provider.js';

const origin = 'https://euroflow.example.test';
const master = randomBytes(32);
function database(variable: string) {
  const connectionString = process.env[variable];
  if (!connectionString || new URL(connectionString).pathname !== '/euroflow_access_test') {
    throw new Error(`${variable} must target a disposable euroflow_access_test database`);
  }
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}
const newKey = () => randomUUID();

test('AI stays local until configured and proposals need audited human confirmation', { timeout: 90_000 }, async t => {
  const adminDb = database('TEST_DB_ADMIN');
  const db = database('TEST_DB_RUNTIME');
  let calls = 0;
  let invalidCategoryReference = false;
  let captured: { prompt?: string; transactions?: AiTransaction[]; categories?: AiCategory[] } = {};
  const ai: AiClient = {
    async explain(_model, _key, prompt, transactions) { calls++; captured = { prompt, transactions }; return 'The selected activity is irregular.'; },
    async propose(_model, _key, transactions, categories) {
      calls++; captured = { transactions, categories };
      return [{ transactionRef: 'selection-1', categoryRef: invalidCategoryReference ? 'category-999' : 'category-1',
        confidence: 83, reason: 'Payee is a grocery store.' }];
    },
  };
  const secrets = secretStore(master);
  const app = buildApp(async () => { await db.$queryRaw`SELECT 1`; }, {
    db, origin, codeKey: deriveKey(master, 'email-codes'), secrets, ai,
    mailFailure: () => assert.fail('Unexpected mail failure'),
  });
  t.after(async () => { await app.close(); await Promise.all([db.$disconnect(), adminDb.$disconnect()]); });

  await adminDb.aiCategoryProposal.deleteMany();
  await adminDb.aiCategoryRule.deleteMany();
  await adminDb.aiConfiguration.deleteMany();
  await adminDb.householdSecret.deleteMany({ where: { name: 'ai.openai.api-key' } });
  await adminDb.recurringOccurrence.deleteMany();
  await adminDb.recurringTemplate.deleteMany();
  await adminDb.bankImport.deleteMany();
  await adminDb.bankAccountMap.deleteMany();
  await adminDb.bankConsentState.deleteMany();
  await adminDb.bankConnection.deleteMany();
  await adminDb.transactionSplit.deleteMany();
  await adminDb.transaction.updateMany({ data: { transferId: null, reconciliationId: null } });
  await adminDb.transaction.deleteMany();
  await adminDb.transfer.deleteMany();
  await adminDb.reconciliation.deleteMany();
  await adminDb.budgetAssignment.deleteMany();
  await adminDb.budgetCategory.deleteMany();
  await adminDb.budgetCategoryGroup.deleteMany();
  await adminDb.account.deleteMany();
  await adminDb.payee.deleteMany();
  await adminDb.mutation.deleteMany();
  await adminDb.auditEntry.deleteMany();
  await adminDb.household.upsert({ where: { id: 1 }, create: { id: 1, name: 'AI test household' }, update: { name: 'AI test household' } });
  const admin = await adminDb.member.upsert({ where: { email: 'm5-admin@example.test' },
    create: { email: 'm5-admin@example.test', role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1 },
    update: { role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1 } });
  const member = await adminDb.member.upsert({ where: { email: 'm5-member@example.test' },
    create: { email: 'm5-member@example.test', role: 'MEMBER', enabled: true, emailVerified: true, householdId: 1 },
    update: { role: 'MEMBER', enabled: true, emailVerified: true, householdId: 1 } });
  async function sessionFor(memberId: string) {
    const token = randomBytes(32).toString('hex');
    const session = await adminDb.loginSession.create({ data: { memberId, fingerprint: fingerprint(token), expiresAt: new Date(Date.now() + 3_600_000) } });
    return { cookie: `__Host-euroflow=${token}`, id: session.id };
  }
  const adminAuth = await sessionFor(admin.id); const memberAuth = await sessionFor(member.id);
  function get(path: string, auth = adminAuth) { return app.inject({ url: `/api${path}`, headers: { cookie: auth.cookie } }); }
  function write(method: string, path: string, body: object, auth = adminAuth) {
    return app.inject({ method, url: `/api${path}`, payload: body, headers: { origin, cookie: auth.cookie,
      'x-euroflow-session': auth.id, 'content-type': 'application/json', 'x-idempotency-key': newKey() } });
  }

  const status = await get('/ai/config');
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().configured, false);
  const noEgress = await write('POST', '/ai/explanations', { prompt: 'Explain my budget', transactionIds: [], sendContext: true }, memberAuth);
  assert.equal(noEgress.statusCode, 409);
  const noConsent = await write('POST', '/ai/explanations', { prompt: 'Explain my budget', transactionIds: [], sendContext: false }, memberAuth);
  assert.equal(noConsent.statusCode, 400);
  assert.equal(calls, 0, 'unconfigured requests must never call the provider');

  const account = await adminDb.account.create({ data: { householdId: 1, name: 'Synthetic account', type: 'CHECKING', currency: 'EUR', openingBalanceCents: 0 } });
  const group = await adminDb.budgetCategoryGroup.create({ data: { householdId: 1, name: 'Living' } });
  const category = await adminDb.budgetCategory.create({ data: { householdId: 1, groupId: group.id, name: 'Groceries' } });
  const transaction = await adminDb.transaction.create({ data: { householdId: 1, accountId: account.id,
    date: new Date('2026-12-01T00:00:00Z'), amountCents: -1234, currency: 'EUR', memo: 'Synthetic Market', createdBy: admin.id } });

  const memberConfig = await write('PUT', '/ai/config', { model: 'gpt-test', apiKey: 'sk-synthetic-test-key-1234567890' }, memberAuth);
  assert.equal(memberConfig.statusCode, 403);
  const savedConfig = await write('PUT', '/ai/config', { model: 'gpt-test', apiKey: 'sk-synthetic-test-key-1234567890' });
  assert.equal(savedConfig.statusCode, 200, savedConfig.body);
  assert.equal(savedConfig.body.includes('sk-synthetic-test-key'), false);
  const encrypted = await adminDb.householdSecret.findUniqueOrThrow({ where: { name: 'ai.openai.api-key' } });
  assert.equal(encrypted.envelope.includes('sk-synthetic-test-key'), false);
  assert.equal(JSON.stringify((await get('/ai/config')).json()).includes('sk-synthetic-test-key'), false);

  const explanation = await write('POST', '/ai/explanations', { prompt: 'Why is spending high?', transactionIds: [transaction.id], sendContext: true }, memberAuth);
  assert.equal(explanation.statusCode, 200, explanation.body);
  assert.equal(explanation.json().answer, 'The selected activity is irregular.');
  assert.equal(captured.prompt, 'Why is spending high?');
  assert.deepEqual(captured.transactions, [{ reference: 'selection-1', date: '2026-12-01', amountCents: -1234,
    currency: 'EUR', payee: null, memo: 'Synthetic Market', category: null }]);

  const generated = await write('POST', '/ai/proposals', { transactionIds: [transaction.id], sendContext: true }, memberAuth);
  assert.equal(generated.statusCode, 201, generated.body);
  assert.deepEqual(captured.categories, [{ reference: 'category-1', name: 'Groceries', group: 'Living' }]);
  assert.equal(JSON.stringify(captured).includes(transaction.id), false, 'provider receives temporary references instead of database IDs');
  const proposal = generated.json().proposals[0];
  assert.equal(proposal.proposedBy, member.id);
  assert.equal(proposal.category.id, category.id);
  assert.equal(proposal.transactionVersion, transaction.version);
  invalidCategoryReference = true;
  const outOfScope = await write('POST', '/ai/proposals', { transactionIds: [transaction.id], sendContext: true }, memberAuth);
  invalidCategoryReference = false;
  assert.equal(outOfScope.statusCode, 502);
  assert.equal(await adminDb.aiCategoryProposal.count(), 1, 'out-of-scope model categories are never persisted');

  const forbiddenAccept = await write('POST', `/ai/proposals/${proposal.id}/accept`, { version: transaction.version }, memberAuth);
  assert.equal(forbiddenAccept.statusCode, 403);
  assert.equal((await adminDb.transaction.findUniqueOrThrow({ where: { id: transaction.id } })).categoryId, null);
  const accepted = await write('POST', `/ai/proposals/${proposal.id}/accept`, { version: transaction.version });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json().category.id, category.id);
  const savedRule = await write('POST', `/ai/proposals/${proposal.id}/rule`, { confirmed: true });
  assert.equal(savedRule.statusCode, 201, savedRule.body);
  assert.equal((await adminDb.aiCategoryRule.count({ where: { matchMemo: 'Synthetic Market', categoryId: category.id } })), 1);
  const listedRules = await get('/ai/rules');
  assert.equal(listedRules.json().rules[0].matchMemo, 'Synthetic Market');
  assert.equal(listedRules.json().rules[0].creator.email, admin.email);

  const future = await write('POST', '/transactions', { accountId: account.id, date: '2026-12-02', amountCents: -500, memo: 'Synthetic Market' });
  assert.equal(future.statusCode, 201, future.body);
  assert.equal(future.json().category.id, category.id, 'approved rule applies to future transactions');
  assert.equal((await adminDb.transaction.findUniqueOrThrow({ where: { id: transaction.id } })).categoryId, category.id,
    'rule creation does not rewrite the already reviewed transaction');
  const deletedRule = await write('DELETE', `/ai/rules/${savedRule.json().id}`, {});
  assert.equal(deletedRule.statusCode, 204);
  assert.equal((await adminDb.transaction.findUniqueOrThrow({ where: { id: future.json().id } })).categoryId, category.id,
    'removing a future rule does not retroactively alter categorized transactions');
  const audit = await adminDb.auditEntry.findMany({ where: { event: { in: ['ai.proposal.accepted', 'ai.rule.created', 'ai.rule.deleted'] } } });
  assert.equal(audit.length, 3);

  const callsBeforeDisable = calls;
  const disabled = await write('DELETE', '/ai/config', {});
  assert.equal(disabled.statusCode, 204);
  assert.equal(await adminDb.householdSecret.findUnique({ where: { name: 'ai.openai.api-key' } }), null);
  const noLongerConfigured = await write('POST', '/ai/explanations', { prompt: 'Try again', transactionIds: [], sendContext: true }, memberAuth);
  assert.equal(noLongerConfigured.statusCode, 409);
  assert.equal(calls, callsBeforeDisable, 'disabling removes the credential and blocks further provider calls');
});
