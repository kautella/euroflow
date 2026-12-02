import { createHash } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Prisma } from '../generated/prisma/client.js';
import type { LedgerSettings } from '../ledger/http.js';
import { lockMember } from '../access/repository.js';
import { authorize, bind, handle, id, idempotencyKey, ledgerCookie, Problem, read, strict, version, write } from '../ledger/http.js';
import { audit, isoDay, lockAccount } from '../ledger/shared.js';
import { openAiClient } from './provider.js';
import type { AiClient, AiTransaction } from './provider.js';

const configBody = Type.Object({ provider: Type.Literal('openai'), model: Type.String({ minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9._-]+$' }),
  apiKey: Type.Optional(Type.String({ minLength: 20, maxLength: 512 })) }, strict);
const previewBody = Type.Object({ transactionIds: Type.Array(id, { minItems: 1, maxItems: 10 }),
  prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })) }, strict);
const confirmBody = Type.Object({ confirmationId: id, sendContext: Type.Literal(true) }, strict);
const proposalParams = Type.Object({ id }, strict);
const acceptBody = Type.Object({ version }, strict);
const ruleBody = Type.Object({ confirmed: Type.Literal(true), categoryId: id, transactionVersion: version,
  payeeId: Type.Optional(id), matchMemo: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })) }, strict);
const proposalQuery = Type.Object({ status: Type.Union([Type.Literal('pending'), Type.Literal('history')]),
  cursor: Type.Optional(id) }, strict);

type Settings = LedgerSettings & { ai?: AiClient };
const keyName = 'ai.openai.api-key';
const confirmationLifetimeMs = 5 * 60_000;
const safeTransaction = (row: {
  id: string; version: number; date: Date; amountCents: number; currency: string;
  payee: { name: string } | null; memo: string | null; category: { name: string } | null;
}, index: number): AiTransaction => ({ reference: `selection-${index + 1}`, date: isoDay(row.date), amountCents: row.amountCents,
  currency: row.currency, payee: row.payee?.name ?? null, memo: row.memo, category: row.category?.name ?? null });

async function configured(db: Prisma.TransactionClient, settings: Settings, householdId: number) {
  await db.$queryRaw`SELECT "householdId" FROM "AiConfiguration" WHERE "householdId" = ${householdId} FOR SHARE`;
  const config = await db.aiConfiguration.findUnique({ where: { householdId } });
  const key = settings.secrets ? await settings.secrets.read(db, keyName) : null;
  if (!config || !key || config.provider !== 'openai') throw new Problem(409, 'ai_not_configured');
  return { config, key, keyFingerprint: createHash('sha256').update(key).digest('hex') };
}

async function selectedTransactions(db: Prisma.TransactionClient, householdId: number, ids: string[]) {
  const rows = await db.transaction.findMany({
    where: { id: { in: ids }, householdId, kind: 'STANDARD', transferId: null },
    select: { id: true, version: true, date: true, amountCents: true, currency: true,
      payee: { select: { name: true } }, memo: true, category: { select: { name: true } },
      splits: { select: { id: true } },
    },
  });
  if (rows.length !== ids.length) throw new Problem(404, 'transaction_missing');
  const byId = new Map(rows.map(row => [row.id, row]));
  const ordered = ids.map(id => byId.get(id)!);
  if (ordered.some(row => row.splits.length)) throw new Problem(400, 'split_transactions_not_supported');
  return ordered;
}

export function aiRoutes(app: FastifyInstance, settings: Settings) {
  const purgeExpiredConfirmations = () => settings.db.aiEgressConfirmation.deleteMany({ where: { expiresAt: { lte: new Date() } } }).catch(() => undefined);
  void purgeExpiredConfirmations();
  const cleanupTimer = setInterval(() => { void purgeExpiredConfirmations(); }, 60 * 60_000);
  cleanupTimer.unref();
  app.addHook('onClose', async () => clearInterval(cleanupTimer));

  app.get('/ai/config', async (request, reply) => read(settings, request, reply, async (db, auth) => {
    const config = await db.aiConfiguration.findUnique({ where: { householdId: auth.householdId } });
    const hasKey = await db.$transaction(async tx => {
      const row = await tx.householdSecret.findUnique({ where: { name: keyName } });
      if (!row || !settings.secrets) return false;
      return !!(await settings.secrets.read(tx, keyName));
    });
    return { configured: !!config && hasKey, provider: config?.provider ?? null,
      model: config?.model ?? null, credentialStored: !!hasKey };
  }));

  app.put<{ Body: Static<typeof configBody> }>('/ai/config', { schema: { body: configBody } }, (request, reply) =>
    write(settings, request, reply, true, async (tx, auth) => {
      if (!settings.secrets) throw new Problem(503, 'secret_store_unavailable');
      bind(request, auth);
      const current = await settings.secrets.read(tx, keyName);
      const apiKey = request.body.apiKey?.trim() || current;
      if (!apiKey) throw new Problem(400, 'api_key_required');
      await tx.aiConfiguration.upsert({ where: { householdId: auth.householdId },
        create: { householdId: auth.householdId, provider: request.body.provider, model: request.body.model.trim(), updatedBy: auth.memberId },
        update: { provider: request.body.provider, model: request.body.model.trim(), updatedBy: auth.memberId },
      });
      if (request.body.apiKey?.trim()) await settings.secrets.set(tx, keyName, apiKey, auth.memberId, request.id);
      await audit(tx, request.id, auth.memberId, 'ai.configured', request.body.provider, { model: request.body.model.trim() });
      return { status: 200, body: { configured: true, provider: request.body.provider, model: request.body.model.trim(), credentialStored: true } };
    }));

  app.delete('/ai/config', (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    await tx.aiConfiguration.deleteMany({ where: { householdId: auth.householdId } });
    await tx.aiEgressConfirmation.deleteMany({ where: { householdId: auth.householdId, status: 'READY' } });
    await settings.secrets?.remove(tx, keyName, auth.memberId, request.id);
    await audit(tx, request.id, auth.memberId, 'ai.disabled', 'openai');
    return { status: 204 };
  }));

  const contextFor = async (tx: Prisma.TransactionClient, auth: { householdId: number }, operation: 'EXPLANATION' | 'PROPOSALS',
    transactionIds: string[], prompt?: string) => {
    const ready = await configured(tx, settings, auth.householdId);
    const rows = await selectedTransactions(tx, auth.householdId, transactionIds);
    const transactions = rows.map((row, index) => safeTransaction(row, index));
    if (operation === 'PROPOSALS' && rows.some(row => row.category !== null)) throw new Problem(409, 'transaction_changed');
    const categories = operation === 'PROPOSALS' ? await tx.budgetCategory.findMany({ where: { householdId: auth.householdId },
      select: { id: true, name: true, group: { select: { name: true } } },
      orderBy: [{ group: { position: 'asc' } }, { group: { createdAt: 'asc' } }, { position: 'asc' }, { createdAt: 'asc' }] }) : [];
    if (operation === 'PROPOSALS' && !categories.length) throw new Problem(409, 'categories_unavailable');
    const input = operation === 'EXPLANATION'
      ? { prompt: prompt!.trim(), transactions }
      : { transactions, allowedCategories: categories.map((item, index) => ({ reference: `category-${index + 1}`, name: item.name, group: item.group.name })) };
    const fingerprint = createHash('sha256').update(JSON.stringify({ provider: ready.config.provider, model: ready.config.model,
      keyFingerprint: ready.keyFingerprint, transactionIds, versions: rows.map(row => row.version), categoryIds: categories.map(item => item.id), input })).digest('hex');
    return { ...ready, rows, categories, transactionIds, input, fingerprint };
  };

  const issuePreview = (operation: 'EXPLANATION' | 'PROPOSALS') => async (request: FastifyRequest<{ Body: Static<typeof previewBody> }>, reply: FastifyReply) =>
    write(settings, request, reply, false, async (tx, auth) => {
      bind(request, auth);
      if (operation === 'EXPLANATION' && !request.body.prompt?.trim()) throw new Problem(400, 'prompt_required');
      const context = await contextFor(tx, auth, operation, request.body.transactionIds, request.body.prompt);
      const expiresAt = new Date(Date.now() + confirmationLifetimeMs);
      const confirmation = await tx.aiEgressConfirmation.create({ data: {
        householdId: auth.householdId, memberId: auth.memberId, sessionId: auth.sessionId,
        operation, provider: context.config.provider, model: context.config.model, fingerprint: context.fingerprint,
        input: context.input as Prisma.InputJsonValue, transactionIds: context.transactionIds,
        categoryIds: context.categories.map(category => category.id), expiresAt,
      } });
      return { status: 201, body: { confirmationId: confirmation.id, provider: confirmation.provider,
        model: confirmation.model, expiresAt: confirmation.expiresAt, sent: context.input } };
    });

  app.post<{ Body: Static<typeof previewBody> }>('/ai/explanations/preview', { schema: { body: previewBody } }, issuePreview('EXPLANATION'));
  app.post<{ Body: Static<typeof previewBody> }>('/ai/proposals/preview', { schema: { body: previewBody } }, issuePreview('PROPOSALS'));

  type Claimed = { confirmation: NonNullable<Awaited<ReturnType<typeof settings.db.aiEgressConfirmation.findUnique>>>;
    auth: Awaited<ReturnType<typeof authorize>>; context: Awaited<ReturnType<typeof contextFor>> };
  async function claim(request: FastifyRequest<{ Body: Static<typeof confirmBody> }>, reply: FastifyReply, operation: 'EXPLANATION' | 'PROPOSALS') {
    return handle(reply, async (): Promise<Claimed> => {
      idempotencyKey(request);
      return settings.db.$transaction(async tx => {
        let auth = await authorize(tx, request, ledgerCookie(settings.origin), false);
        bind(request, auth);
        await lockMember(tx, 'id', auth.memberId);
        auth = await authorize(tx, request, ledgerCookie(settings.origin), false);
        bind(request, auth);
        const confirmation = await tx.aiEgressConfirmation.findFirst({ where: { id: request.body.confirmationId,
          householdId: auth.householdId, memberId: auth.memberId, sessionId: auth.sessionId, operation } });
        if (!confirmation) throw new Problem(404, 'confirmation_missing');
        if (confirmation.status === 'COMPLETED') throw new Problem(409, 'confirmation_consumed');
        if (confirmation.status !== 'READY') throw new Problem(409, confirmation.status === 'PROCESSING' ? 'ai_request_in_progress' : 'confirmation_consumed');
        if (confirmation.expiresAt.getTime() <= Date.now()) throw new Problem(409, 'confirmation_expired');
        const snapshot = await contextFor(tx, auth, operation, confirmation.transactionIds,
          operation === 'EXPLANATION' ? (confirmation.input as { prompt: string }).prompt : undefined);
        if (snapshot.fingerprint !== confirmation.fingerprint || snapshot.config.provider !== confirmation.provider
          || snapshot.config.model !== confirmation.model) throw new Problem(409, 'preview_context_changed');
        const claimed = await tx.aiEgressConfirmation.updateMany({ where: { id: confirmation.id, status: 'READY', expiresAt: { gt: new Date() } },
          data: { status: 'PROCESSING' } });
        if (claimed.count !== 1) throw new Problem(409, 'ai_request_in_progress');
        return { confirmation: { ...confirmation, status: 'PROCESSING' }, auth, context: snapshot };
      });
    });
  }

  async function failConfirmation(request: FastifyRequest<{ Body: Static<typeof confirmBody> }>, id: string, reason: string) {
    return settings.db.$transaction(async tx => {
      const auth = await authorize(tx, request, ledgerCookie(settings.origin), false);
      bind(request, auth);
      const row = await tx.aiEgressConfirmation.findFirst({ where: { id, householdId: auth.householdId, memberId: auth.memberId, sessionId: auth.sessionId } });
      if (row?.status === 'PROCESSING') await tx.aiEgressConfirmation.update({ where: { id }, data: {
        status: 'FAILED', input: {}, transactionIds: [], categoryIds: [], result: { error: reason },
      } });
    });
  }

  app.post<{ Body: Static<typeof confirmBody> }>('/ai/explanations', { schema: { body: confirmBody } }, async (request, reply) => {
    const claimed = await claim(request, reply, 'EXPLANATION');
    if ('sent' in claimed) return claimed;
    try {
      const input = claimed.confirmation.input as { prompt: string; transactions: AiTransaction[] };
      const answer = await (settings.ai ?? openAiClient()).explain(claimed.confirmation.model, claimed.context.key, input.prompt, input.transactions);
      const result = { answer, provider: claimed.confirmation.provider, model: claimed.confirmation.model };
      const finalized = await write(settings, request, reply, false, async (tx, auth) => {
        const row = await tx.aiEgressConfirmation.findFirst({ where: { id: claimed.confirmation.id, householdId: auth.householdId,
          memberId: auth.memberId, sessionId: auth.sessionId, status: 'PROCESSING' } });
        if (!row) throw new Problem(409, 'confirmation_consumed');
        await tx.aiEgressConfirmation.update({ where: { id: row.id }, data: { status: 'COMPLETED', input: {}, transactionIds: [], categoryIds: [] } });
        await audit(tx, request.id, auth.memberId, 'ai.requested', 'explanation', {
          provider: row.provider, model: row.model, selectionCount: input.transactions.length,
        });
        return { status: 200, body: result };
      });
      return finalized;
    } catch (error) {
      request.log.warn({ err: error, requestId: request.id }, 'AI explanation request failed');
      await failConfirmation(request, claimed.confirmation.id, 'ai_provider_failed');
      return reply.code(502).send({ error: 'ai_provider_failed' });
    }
  });

  app.post<{ Body: Static<typeof confirmBody> }>('/ai/proposals', { schema: { body: confirmBody } }, async (request, reply) => {
    const claimed = await claim(request, reply, 'PROPOSALS');
    if ('sent' in claimed) return claimed;
    const input = claimed.confirmation.input as { transactions: AiTransaction[]; allowedCategories: { reference: string; name: string; group: string }[] };
    let proposals: Awaited<ReturnType<AiClient['propose']>>;
    try {
      proposals = await (settings.ai ?? openAiClient()).propose(claimed.confirmation.model, claimed.context.key, input.transactions, input.allowedCategories);
      const transactionRefs = new Map(input.transactions.map((item, index) => [item.reference, claimed.confirmation.transactionIds[index]]));
      const categoryRefs = new Map(input.allowedCategories.map((item, index) => [item.reference, claimed.confirmation.categoryIds[index]]));
      if (new Set(proposals.map(item => item.transactionRef)).size !== proposals.length
        || proposals.some(item => !transactionRefs.has(item.transactionRef) || !categoryRefs.has(item.categoryRef))) {
        throw new Problem(502, 'ai_invalid_proposals');
      }
      return write(settings, request, reply, false, async (tx, auth) => {
        const row = await tx.aiEgressConfirmation.findFirst({ where: { id: claimed.confirmation.id, householdId: auth.householdId,
          memberId: auth.memberId, sessionId: auth.sessionId, status: 'PROCESSING' } });
        if (!row) throw new Problem(409, 'confirmation_consumed');
        const current = await selectedTransactions(tx, auth.householdId, row.transactionIds);
        if (current.some((item, index) => item.version !== claimed.context.rows[index].version || item.category !== null)) {
          throw new Problem(409, 'transaction_changed');
        }
        const created = [];
        for (const proposal of proposals) {
          const transactionId = transactionRefs.get(proposal.transactionRef)!;
          const item = current.find(entry => entry.id === transactionId)!;
          const record = await tx.aiCategoryProposal.create({ data: {
            householdId: auth.householdId, transactionId: item.id, transactionVersion: item.version,
            categoryId: categoryRefs.get(proposal.categoryRef)!, reason: proposal.reason.trim(), confidence: proposal.confidence,
            provider: row.provider, model: row.model, proposedBy: auth.memberId,
          }, include: { category: { select: { id: true, name: true, group: { select: { name: true } } } },
            transaction: { select: { id: true, version: true, date: true, amountCents: true, currency: true,
              payeeId: true, payee: { select: { id: true, name: true } }, memo: true, category: { select: { id: true, name: true } } } },
            proposer: { select: { email: true } },
          } });
          await audit(tx, request.id, auth.memberId, 'ai.proposal.created', record.id, {
            transactionId: item.id, categoryId: record.categoryId, provider: record.provider, model: record.model,
          });
          created.push(record);
        }
        const result = { proposals: created, provider: row.provider, model: row.model };
        await tx.aiEgressConfirmation.update({ where: { id: row.id }, data: { status: 'COMPLETED', input: {}, transactionIds: [], categoryIds: [] } });
        await audit(tx, request.id, auth.memberId, 'ai.requested', 'categorization', {
          provider: row.provider, model: row.model, selectionCount: input.transactions.length,
        });
        return { status: 201, body: result };
      });
    } catch (error) {
      request.log.warn({ err: error, requestId: request.id }, 'AI categorization request failed');
      await failConfirmation(request, claimed.confirmation.id, error instanceof Problem ? error.reason : 'ai_provider_failed');
      return reply.code(error instanceof Problem ? error.status : 502).send({ error: error instanceof Problem ? error.reason : 'ai_provider_failed' });
    }
  });

  app.get<{ Querystring: Static<typeof proposalQuery> }>('/ai/proposals', { schema: { querystring: proposalQuery } },
    async (request, reply) => read(settings, request, reply, async (db, auth) => {
      const limit = 20;
      const status = request.query.status === 'pending' ? 'PENDING' : { in: ['ACCEPTED', 'REJECTED'] };
      const where = { householdId: auth.householdId, status };
      const [proposals, total, pendingCount] = await Promise.all([
        db.aiCategoryProposal.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1,
          ...(request.query.cursor ? { cursor: { id: request.query.cursor }, skip: 1 } : {}),
          include: { category: { select: { id: true, name: true, group: { select: { name: true } } } }, proposer: { select: { email: true } },
            transaction: { select: { id: true, version: true, date: true, amountCents: true, currency: true, payeeId: true,
              payee: { select: { id: true, name: true } }, memo: true, category: { select: { id: true, name: true } } } } } }),
        db.aiCategoryProposal.count({ where }), db.aiCategoryProposal.count({ where: { householdId: auth.householdId, status: 'PENDING' } }),
      ]);
      const hasMore = proposals.length > limit;
      const page = hasMore ? proposals.slice(0, limit) : proposals;
      return { proposals: page, nextCursor: hasMore ? page.at(-1)?.id ?? null : null, total, pendingCount };
    }));

  app.post<{ Params: Static<typeof proposalParams>; Body: Static<typeof acceptBody> }>('/ai/proposals/:id/accept',
    { schema: { params: proposalParams, body: acceptBody } }, (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      const proposal = await tx.aiCategoryProposal.findFirst({ where: { id: request.params.id, householdId: auth.householdId, status: 'PENDING' },
        include: { transaction: { select: { accountId: true } } } });
      if (!proposal) throw new Problem(404, 'proposal_missing');
      await lockAccount(tx, auth.householdId, proposal.transaction.accountId);
      const claimed = await tx.aiCategoryProposal.updateMany({ where: { id: proposal.id, householdId: auth.householdId, status: 'PENDING' },
        data: { status: 'ACCEPTED', reviewedBy: auth.memberId, reviewedAt: new Date() } });
      if (claimed.count !== 1) throw new Problem(409, 'proposal_already_reviewed');
      const transaction = await tx.transaction.findFirst({ where: { id: proposal.transactionId, householdId: auth.householdId },
        include: { splits: { select: { id: true } } } });
      if (!transaction) throw new Problem(404, 'transaction_missing');
      if (transaction.version !== request.body.version || transaction.version !== proposal.transactionVersion) {
        throw new Problem(409, 'stale_record', { version: transaction.version });
      }
      if (transaction.transferId || transaction.lockedAt || transaction.splits.length || transaction.categoryId) {
        throw new Problem(409, 'transaction_not_categorizable');
      }
      const category = await tx.budgetCategory.findFirst({ where: { id: proposal.categoryId, householdId: auth.householdId }, select: { id: true } });
      if (!category) throw new Problem(409, 'category_changed');
      const updated = await tx.transaction.update({ where: { id: transaction.id }, data: { categoryId: category.id, version: { increment: 1 } },
        include: { category: { select: { id: true, name: true } } } });
      await audit(tx, request.id, auth.memberId, 'budget.transaction.categorized', updated.id,
        { categoryId: category.id, aiProposalId: proposal.id });
      await audit(tx, request.id, auth.memberId, 'ai.proposal.accepted', proposal.id, { transactionId: updated.id, categoryId: category.id });
      return { status: 200, body: { id: updated.id, version: updated.version, category: updated.category } };
    }));

  app.post<{ Params: Static<typeof proposalParams> }>('/ai/proposals/:id/reject', { schema: { params: proposalParams, body: Type.Object({}, strict) } },
    (request, reply) => write(settings, request, reply, false, async (tx, auth) => {
      const changed = await tx.aiCategoryProposal.updateMany({ where: { id: request.params.id, householdId: auth.householdId, status: 'PENDING' },
        data: { status: 'REJECTED', reviewedBy: auth.memberId, reviewedAt: new Date() } });
      if (changed.count !== 1) throw new Problem(404, 'proposal_missing');
      await audit(tx, request.id, auth.memberId, 'ai.proposal.rejected', request.params.id);
      return { status: 200, body: { id: request.params.id, status: 'REJECTED' } };
    }));

  app.post<{ Params: Static<typeof proposalParams>; Body: Static<typeof ruleBody> }>('/ai/proposals/:id/rule',
    { schema: { params: proposalParams, body: ruleBody } }, (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      const proposal = await tx.aiCategoryProposal.findFirst({ where: { id: request.params.id, householdId: auth.householdId, status: 'ACCEPTED' },
        include: { transaction: { select: { payeeId: true, memo: true, categoryId: true, version: true } } } });
      if (!proposal) throw new Problem(409, 'proposal_must_be_accepted');
      if (proposal.transaction.version !== request.body.transactionVersion || proposal.transaction.categoryId !== request.body.categoryId
        || proposal.categoryId !== request.body.categoryId) throw new Problem(409, 'rule_unavailable');
      const matcher = proposal.transaction.payeeId ? { payeeId: proposal.transaction.payeeId, matchMemo: null }
        : proposal.transaction.memo?.trim() ? { payeeId: null, matchMemo: proposal.transaction.memo.trim() } : null;
      if (!matcher || matcher.payeeId !== (request.body.payeeId ?? null) || matcher.matchMemo !== (request.body.matchMemo ?? null)) {
        throw new Problem(409, 'rule_unavailable');
      }
      const currentRule = await tx.aiCategoryRule.findFirst({ where: { householdId: auth.householdId, ...matcher } });
      const rule = currentRule
        ? await tx.aiCategoryRule.update({ where: { id: currentRule.id }, data: { categoryId: proposal.categoryId } })
        : await tx.aiCategoryRule.create({ data: { householdId: auth.householdId, ...matcher,
          categoryId: proposal.categoryId, createdBy: auth.memberId } });
      await audit(tx, request.id, auth.memberId, currentRule ? 'ai.rule.updated' : 'ai.rule.created', rule.id,
        { payeeId: rule.payeeId, matchMemo: rule.matchMemo, categoryId: rule.categoryId, appliesTo: 'future_transactions_only' });
      return { status: currentRule ? 200 : 201, body: { id: rule.id, payeeId: rule.payeeId, matchMemo: rule.matchMemo,
        categoryId: rule.categoryId, createdAt: rule.createdAt, updatedAt: rule.updatedAt } };
    }));

  app.get('/ai/rules', async (request, reply) => read(settings, request, reply, async (db, auth) => ({
    rules: await db.aiCategoryRule.findMany({ where: { householdId: auth.householdId }, orderBy: { createdAt: 'desc' },
      include: { payee: { select: { name: true } }, category: { select: { id: true, name: true, group: { select: { name: true } } } },
        creator: { select: { email: true } } },
    }),
  })));

  app.delete<{ Params: Static<typeof proposalParams> }>('/ai/rules/:id', { schema: { params: proposalParams, body: Type.Object({}, strict) } },
    (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      const rule = await tx.aiCategoryRule.findFirst({ where: { id: request.params.id, householdId: auth.householdId } });
      if (!rule) throw new Problem(404, 'rule_missing');
      await tx.aiCategoryRule.delete({ where: { id: rule.id } });
      await audit(tx, request.id, auth.memberId, 'ai.rule.deleted', rule.id,
        { payeeId: rule.payeeId, matchMemo: rule.matchMemo, categoryId: rule.categoryId });
      return { status: 204 };
    }));
}
