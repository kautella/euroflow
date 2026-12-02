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
  let pauseNextExplain = false;
  let notifyExplainEntered!: () => void;
  let releaseExplain!: () => void;
  const explainEntered = new Promise<void>(resolve => { notifyExplainEntered = resolve; });
  const explainGate = new Promise<void>(resolve => { releaseExplain = resolve; });
  let captured: { prompt?: string; transactions?: AiTransaction[]; categories?: AiCategory[] } = {};
  const ai: AiClient = {
    async explain(_model, _key, prompt, transactions) {
      calls++; captured = { prompt, transactions };
      if (pauseNextExplain) { pauseNextExplain = false; notifyExplainEntered(); await explainGate; }
      return 'The selected activity is irregular.';
    },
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

  await adminDb.aiEgressConfirmation.deleteMany();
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
  function write(method: string, path: string, body: object, auth = adminAuth, key = newKey()) {
    return app.inject({ method, url: `/api${path}`, payload: body, headers: { origin, cookie: auth.cookie,
      'x-euroflow-session': auth.id, 'content-type': 'application/json', 'x-idempotency-key': key } });
  }

  const status = await get('/ai/config');
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().configured, false);
  const noEgress = await write('POST', '/ai/explanations/preview', { prompt: 'Explain my budget', transactionIds: [newKey()] }, memberAuth);
  assert.equal(noEgress.statusCode, 409);
  const noConsent = await write('POST', '/ai/explanations', { confirmationId: newKey(), sendContext: false }, memberAuth);
  assert.equal(noConsent.statusCode, 400);
  assert.equal(calls, 0, 'unconfigured requests must never call the provider');

  const account = await adminDb.account.create({ data: { householdId: 1, name: 'Synthetic account', type: 'CHECKING', currency: 'EUR', openingBalanceCents: 0 } });
  const group = await adminDb.budgetCategoryGroup.create({ data: { householdId: 1, name: 'Living' } });
  const category = await adminDb.budgetCategory.create({ data: { householdId: 1, groupId: group.id, name: 'Groceries' } });
  const transaction = await adminDb.transaction.create({ data: { householdId: 1, accountId: account.id,
    date: new Date('2026-12-01T00:00:00Z'), amountCents: -1234, currency: 'EUR', memo: 'Synthetic Market', createdBy: admin.id } });

  const memberConfig = await write('PUT', '/ai/config', { provider: 'openai', model: 'gpt-test', apiKey: 'sk-synthetic-test-key-1234567890' }, memberAuth);
  assert.equal(memberConfig.statusCode, 403);
  const missingProvider = await write('PUT', '/ai/config', { model: 'gpt-test', apiKey: 'sk-synthetic-test-key-1234567890' });
  assert.equal(missingProvider.statusCode, 400);
  const savedConfig = await write('PUT', '/ai/config', { provider: 'openai', model: 'gpt-test', apiKey: 'sk-synthetic-test-key-1234567890' });
  assert.equal(savedConfig.statusCode, 200, savedConfig.body);
  assert.equal(savedConfig.body.includes('sk-synthetic-test-key'), false);
  const encrypted = await adminDb.householdSecret.findUniqueOrThrow({ where: { name: 'ai.openai.api-key' } });
  assert.equal(encrypted.envelope.includes('sk-synthetic-test-key'), false);
  assert.equal(JSON.stringify((await get('/ai/config')).json()).includes('sk-synthetic-test-key'), false);

  const explanationPreview = await write('POST', '/ai/explanations/preview', { prompt: 'Why is spending high?', transactionIds: [transaction.id] }, memberAuth);
  assert.equal(explanationPreview.statusCode, 201, explanationPreview.body);
  assert.equal(calls, 0, 'preview generation never calls the provider');
  await adminDb.transaction.update({ where: { id: transaction.id }, data: { memo: 'Changed after preview', version: { increment: 1 } } });
  const staleExplanation = await write('POST', '/ai/explanations', { confirmationId: explanationPreview.json().confirmationId, sendContext: true }, memberAuth);
  assert.equal(staleExplanation.statusCode, 409, 'changed financial context requires a fresh preview');
  assert.equal(calls, 0, 'stale previews never call the provider');
  const staleConfigPreview = await write('POST', '/ai/explanations/preview', { prompt: 'Why is spending high?', transactionIds: [transaction.id] }, memberAuth);
  await adminDb.$transaction(async tx => {
    await tx.aiConfiguration.update({ where: { householdId: 1 }, data: { model: 'gpt-rotated', updatedBy: admin.id } });
    await secrets.set(tx, 'ai.openai.api-key', 'sk-synthetic-rotated-test-key-123456', admin.id, randomUUID());
  });
  const staleConfig = await write('POST', '/ai/explanations', { confirmationId: staleConfigPreview.json().confirmationId, sendContext: true }, memberAuth);
  assert.equal(staleConfig.statusCode, 409, 'provider or credential changes invalidate reviewed previews');
  assert.equal(calls, 0, 'changed provider configuration never receives stale context');
  await write('PUT', '/ai/config', { provider: 'openai', model: 'gpt-test', apiKey: 'sk-synthetic-test-key-1234567890' });
  const freshExplanationPreview = await write('POST', '/ai/explanations/preview', { prompt: 'Why is spending high?', transactionIds: [transaction.id] }, memberAuth);
  const explanationToken = freshExplanationPreview.json().confirmationId;
  pauseNextExplain = true;
  const firstExplanation = write('POST', '/ai/explanations', { confirmationId: explanationToken, sendContext: true }, memberAuth);
  await explainEntered;
  const concurrentReplay = await write('POST', '/ai/explanations', { confirmationId: explanationToken, sendContext: true }, memberAuth);
  assert.equal(concurrentReplay.statusCode, 409, 'an in-flight confirmation cannot be used to duplicate provider egress');
  releaseExplain();
  const explanation = await firstExplanation;
  assert.equal(explanation.statusCode, 200, explanation.body);
  assert.equal(calls, 1);
  const replay = await write('POST', '/ai/explanations', { confirmationId: explanationToken, sendContext: true }, memberAuth);
  assert.equal(replay.statusCode, 409);
  assert.equal(calls, 1, 'a completed confirmation cannot cause a second provider call');
  const crossSession = await write('POST', '/ai/explanations', { confirmationId: explanationToken, sendContext: true }, adminAuth);
  assert.equal(crossSession.statusCode, 404, 'confirmation tokens are actor and session bound');
  assert.equal(explanation.json().answer, 'The selected activity is irregular.');
  assert.equal(captured.prompt, 'Why is spending high?');
  assert.deepEqual(captured.transactions, [{ reference: 'selection-1', date: '2026-12-01', amountCents: -1234,
    currency: 'EUR', payee: null, memo: 'Changed after preview', category: null }]);

  const proposalPreview = await write('POST', '/ai/proposals/preview', { transactionIds: [transaction.id] }, memberAuth);
  assert.equal(proposalPreview.statusCode, 201, proposalPreview.body);
  assert.equal(calls, 1, 'proposal previews never call the provider');
  await adminDb.budgetCategory.update({ where: { id: category.id }, data: { name: 'Updated after preview' } });
  const staleProposalPreview = await write('POST', '/ai/proposals', { confirmationId: proposalPreview.json().confirmationId, sendContext: true }, memberAuth);
  assert.equal(staleProposalPreview.statusCode, 409, 'changed category names require a fresh proposal preview');
  assert.equal(calls, 1, 'stale category previews never call the provider');
  await adminDb.budgetCategory.update({ where: { id: category.id }, data: { name: 'Groceries' } });
  const freshProposalPreview = await write('POST', '/ai/proposals/preview', { transactionIds: [transaction.id] }, memberAuth);
  const generated = await write('POST', '/ai/proposals', { confirmationId: freshProposalPreview.json().confirmationId, sendContext: true }, memberAuth);
  assert.equal(generated.statusCode, 201, generated.body);
  assert.deepEqual(captured.categories, [{ reference: 'category-1', name: 'Groceries', group: 'Living' }]);
  assert.equal(JSON.stringify(captured).includes(transaction.id), false, 'provider receives temporary references instead of database IDs');
  const proposal = generated.json().proposals[0];
  const currentTransaction = await adminDb.transaction.findUniqueOrThrow({ where: { id: transaction.id } });
  assert.equal(proposal.proposedBy, member.id);
  assert.equal(proposal.category.id, category.id);
  assert.equal(proposal.transactionVersion, currentTransaction.version);
  invalidCategoryReference = true;
  const outOfScopePreview = await write('POST', '/ai/proposals/preview', { transactionIds: [transaction.id] }, memberAuth);
  const outOfScope = await write('POST', '/ai/proposals', { confirmationId: outOfScopePreview.json().confirmationId, sendContext: true }, memberAuth);
  invalidCategoryReference = false;
  assert.equal(outOfScope.statusCode, 502);
  assert.equal(await adminDb.aiCategoryProposal.count(), 1, 'out-of-scope model categories are never persisted');

  const forbiddenAccept = await write('POST', `/ai/proposals/${proposal.id}/accept`, { version: currentTransaction.version }, memberAuth);
  assert.equal(forbiddenAccept.statusCode, 403);
  assert.equal((await adminDb.transaction.findUniqueOrThrow({ where: { id: transaction.id } })).categoryId, null);
  const accepted = await write('POST', `/ai/proposals/${proposal.id}/accept`, { version: currentTransaction.version });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.equal(accepted.json().category.id, category.id);
  const staleRule = await write('POST', `/ai/proposals/${proposal.id}/rule`, { confirmed: true, categoryId: category.id,
    transactionVersion: accepted.json().version, matchMemo: 'Changed memo' });
  assert.equal(staleRule.statusCode, 409, 'rule confirmation must match the shown memo');
  const savedRule = await write('POST', `/ai/proposals/${proposal.id}/rule`, { confirmed: true, categoryId: category.id,
    transactionVersion: accepted.json().version, matchMemo: 'Changed after preview' });
  assert.equal(savedRule.statusCode, 201, savedRule.body);
  assert.equal((await adminDb.aiCategoryRule.count({ where: { matchMemo: 'Changed after preview', categoryId: category.id } })), 1);
  const listedRules = await get('/ai/rules');
  assert.equal(listedRules.json().rules[0].matchMemo, 'Changed after preview');
  assert.equal(listedRules.json().rules[0].creator.email, admin.email);

  const future = await write('POST', '/transactions', { accountId: account.id, date: '2026-12-02', amountCents: -500, memo: 'Changed after preview' });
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

  for (let index = 0; index < 21; index++) await adminDb.aiCategoryProposal.create({ data: {
    householdId: 1, transactionId: transaction.id, transactionVersion: accepted.json().version, categoryId: category.id,
    reason: `Synthetic history ${index}`, confidence: 50, provider: 'openai', model: 'gpt-test', proposedBy: member.id,
    status: 'REJECTED', reviewedBy: admin.id, reviewedAt: new Date(),
  } });
  const firstHistory = await get('/ai/proposals?status=history');
  assert.equal(firstHistory.statusCode, 200, firstHistory.body);
  assert.equal(firstHistory.json().proposals.length, 20);
  assert.ok(firstHistory.json().nextCursor);
  const nextHistory = await get(`/ai/proposals?status=history&cursor=${firstHistory.json().nextCursor}`);
  assert.equal(nextHistory.statusCode, 200, nextHistory.body);
  assert.equal(firstHistory.json().proposals.length + nextHistory.json().proposals.length, 22,
    'pagination keeps all reviewed proposal history reachable');

  const raceTransaction = await adminDb.transaction.create({ data: { householdId: 1, accountId: account.id,
    date: new Date('2026-12-03T00:00:00Z'), amountCents: -750, currency: 'EUR', memo: 'Synthetic race fixture', createdBy: admin.id } });
  const raceProposal = await adminDb.aiCategoryProposal.create({ data: { householdId: 1, transactionId: raceTransaction.id,
    transactionVersion: raceTransaction.version, categoryId: category.id, reason: 'Synthetic race test', confidence: 70,
    provider: 'openai', model: 'gpt-test', proposedBy: member.id } });
  const [raceAccept, raceReject] = await Promise.all([
    write('POST', `/ai/proposals/${raceProposal.id}/accept`, { version: raceTransaction.version }, adminAuth),
    write('POST', `/ai/proposals/${raceProposal.id}/reject`, {}, memberAuth),
  ]);
  assert.equal([raceAccept.statusCode, raceReject.statusCode].filter(code => code >= 200 && code < 300).length, 1,
    'accept and dismiss atomically claim a proposal so only one review wins');
  const raced = await adminDb.aiCategoryProposal.findUniqueOrThrow({ where: { id: raceProposal.id } });
  const racedTransaction = await adminDb.transaction.findUniqueOrThrow({ where: { id: raceTransaction.id } });
  assert.equal(raced.status === 'ACCEPTED', racedTransaction.categoryId === category.id);

  const callsBeforeDisable = calls;
  const disabled = await write('DELETE', '/ai/config', {});
  assert.equal(disabled.statusCode, 204);
  assert.equal(await adminDb.householdSecret.findUnique({ where: { name: 'ai.openai.api-key' } }), null);
  const noLongerConfigured = await write('POST', '/ai/explanations/preview', { prompt: 'Try again', transactionIds: [transaction.id] }, memberAuth);
  assert.equal(noLongerConfigured.statusCode, 409);
  assert.equal(calls, callsBeforeDisable, 'disabling removes the credential and blocks further provider calls');
  assert.equal((await get('/ai/proposals?status=pending')).statusCode, 200, 'local proposal review remains available while AI is disabled');
  assert.equal((await get('/ai/proposals?status=history')).json().proposals.length, 20, 'proposal history remains available while AI is disabled');
  assert.equal((await get('/ai/rules')).statusCode, 200, 'local rule removal remains available while AI is disabled');
});
