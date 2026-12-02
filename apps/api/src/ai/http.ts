import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '../generated/prisma/client.js';
import type { LedgerSettings } from '../ledger/http.js';
import { id, Problem, read, strict, version, write } from '../ledger/http.js';
import { audit, isoDay } from '../ledger/shared.js';
import { openAiClient } from './provider.js';
import type { AiClient, AiTransaction } from './provider.js';

const configBody = Type.Object({ model: Type.String({ minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9._-]+$' }),
  apiKey: Type.Optional(Type.String({ minLength: 20, maxLength: 512 })) }, strict);
const requestBody = Type.Object({ prompt: Type.String({ minLength: 1, maxLength: 500 }),
  transactionIds: Type.Array(id, { maxItems: 10 }), sendContext: Type.Literal(true) }, strict);
const proposalBody = Type.Object({ transactionIds: Type.Array(id, { minItems: 1, maxItems: 10 }), sendContext: Type.Literal(true) }, strict);
const proposalParams = Type.Object({ id }, strict);
const acceptBody = Type.Object({ version }, strict);
const ruleBody = Type.Object({ confirmed: Type.Literal(true) }, strict);

type Settings = LedgerSettings & { ai?: AiClient };
const keyName = 'ai.openai.api-key';
const safeTransaction = (row: {
  id: string; version: number; date: Date; amountCents: number; currency: string;
  payee: { name: string } | null; memo: string | null; category: { name: string } | null;
}, index: number): AiTransaction => ({ reference: `selection-${index + 1}`, date: isoDay(row.date), amountCents: row.amountCents,
  currency: row.currency, payee: row.payee?.name ?? null, memo: row.memo, category: row.category?.name ?? null });

async function configured(settings: Settings, householdId: number) {
  const [config, key] = await Promise.all([
    settings.db.aiConfiguration.findUnique({ where: { householdId } }),
    settings.db.$transaction(tx => settings.secrets ? settings.secrets.read(tx, keyName) : Promise.resolve(null)),
  ]);
  if (!config || !key || config.provider !== 'openai') throw new Problem(409, 'ai_not_configured');
  return { config, key };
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
  app.get('/ai/config', async (request, reply) => read(settings, request, reply, async (db, auth) => {
    const config = await db.aiConfiguration.findUnique({ where: { householdId: auth.householdId } });
    const hasKey = await db.$transaction(tx => settings.secrets ? settings.secrets.read(tx, keyName) : Promise.resolve(null));
    return { configured: !!config && !!hasKey, provider: config?.provider ?? null,
      model: config?.model ?? null, credentialStored: !!hasKey };
  }));

  app.put<{ Body: Static<typeof configBody> }>('/ai/config', { schema: { body: configBody } }, (request, reply) =>
    write(settings, request, reply, true, async (tx, auth) => {
      if (!settings.secrets) throw new Problem(503, 'secret_store_unavailable');
      const current = await settings.secrets.read(tx, keyName);
      const apiKey = request.body.apiKey?.trim() || current;
      if (!apiKey) throw new Problem(400, 'api_key_required');
      await tx.aiConfiguration.upsert({ where: { householdId: auth.householdId },
        create: { householdId: auth.householdId, provider: 'openai', model: request.body.model.trim(), updatedBy: auth.memberId },
        update: { provider: 'openai', model: request.body.model.trim(), updatedBy: auth.memberId },
      });
      if (request.body.apiKey?.trim()) await settings.secrets.set(tx, keyName, apiKey, auth.memberId, request.id);
      await audit(tx, request.id, auth.memberId, 'ai.configured', 'openai', { model: request.body.model.trim() });
      return { status: 200, body: { configured: true, provider: 'openai', model: request.body.model.trim(), credentialStored: true } };
    }));

  app.delete('/ai/config', (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    await tx.aiConfiguration.deleteMany({ where: { householdId: auth.householdId } });
    await settings.secrets?.remove(tx, keyName, auth.memberId, request.id);
    await audit(tx, request.id, auth.memberId, 'ai.disabled', 'openai');
    return { status: 204 };
  }));

  app.post<{ Body: Static<typeof requestBody> }>('/ai/explanations', { schema: { body: requestBody } }, async (request, reply) => {
    const context = await read(settings, request, reply, async (db, auth) => {
      const ready = await configured(settings, auth.householdId);
      const rows = await selectedTransactions(db, auth.householdId, request.body.transactionIds);
      return { auth, ...ready, transactions: rows.map(safeTransaction) };
    });
    if (!context || 'sent' in context) return context;
    try {
      const answer = await (settings.ai ?? openAiClient()).explain(context.config.model, context.key,
        request.body.prompt.trim(), context.transactions);
      await settings.db.$transaction(tx => audit(tx, request.id, context.auth.memberId, 'ai.requested', 'explanation', {
        provider: 'openai', model: context.config.model, selectionCount: context.transactions.length,
      }));
      return { answer, provider: 'openai', model: context.config.model,
        sent: { prompt: request.body.prompt.trim(), transactions: context.transactions } };
    } catch (error) {
      request.log.warn({ err: error, requestId: request.id }, 'AI explanation request failed');
      return reply.code(502).send({ error: 'ai_provider_failed' });
    }
  });

  app.post<{ Body: Static<typeof proposalBody> }>('/ai/proposals', { schema: { body: proposalBody } }, async (request, reply) => {
    const context = await read(settings, request, reply, async (db, auth) => {
      const ready = await configured(settings, auth.householdId);
      const rows = await selectedTransactions(db, auth.householdId, request.body.transactionIds);
      if (rows.some(row => row.category !== null)) throw new Problem(409, 'transaction_changed');
      const categories = await db.budgetCategory.findMany({ where: { householdId: auth.householdId },
        select: { id: true, name: true, group: { select: { name: true } } },
        orderBy: [{ group: { position: 'asc' } }, { group: { createdAt: 'asc' } }, { position: 'asc' }, { createdAt: 'asc' }] });
      return { auth, ...ready, rows, transactions: rows.map(safeTransaction), categories };
    });
    if (!context || 'sent' in context) return context;
    if (!context.categories.length) throw new Problem(409, 'categories_unavailable');
    let proposals;
    try {
      proposals = await (settings.ai ?? openAiClient()).propose(context.config.model, context.key,
        context.transactions, context.categories.map((category, index) => ({ reference: `category-${index + 1}`, name: category.name, group: category.group.name })));
    } catch (error) {
      request.log.warn({ err: error, requestId: request.id }, 'AI categorization request failed');
      return reply.code(502).send({ error: 'ai_provider_failed' });
    }
    const transactionRefs = new Map(context.transactions.map((item, index) => [item.reference, context.rows[index].id]));
    const categoryRefs = new Map(context.categories.map((item, index) => [`category-${index + 1}`, item.id]));
    if (new Set(proposals.map(item => item.transactionRef)).size !== proposals.length
      || proposals.some(item => !transactionRefs.has(item.transactionRef) || !categoryRefs.has(item.categoryRef))) {
      request.log.warn({ requestId: request.id }, 'AI provider returned out-of-scope proposal data');
      return reply.code(502).send({ error: 'ai_invalid_proposals' });
    }
    return write(settings, request, reply, false, async (tx, auth) => {
      const current = await selectedTransactions(tx, auth.householdId, request.body.transactionIds);
      if (current.some((row, index) => row.category !== null || row.version !== context.rows[index].version)) {
        throw new Problem(409, 'transaction_changed');
      }
      const created = [];
      for (const proposal of proposals) {
        const transactionId = transactionRefs.get(proposal.transactionRef)!;
        const row = current.find(item => item.id === transactionId)!;
        const record = await tx.aiCategoryProposal.create({ data: {
          householdId: auth.householdId, transactionId: row.id, transactionVersion: row.version,
          categoryId: categoryRefs.get(proposal.categoryRef)!, reason: proposal.reason.trim(), confidence: proposal.confidence,
          provider: 'openai', model: context.config.model, proposedBy: auth.memberId,
        }, include: { category: { select: { id: true, name: true, group: { select: { name: true } } } },
          transaction: { select: { id: true, date: true, amountCents: true, currency: true, payee: { select: { name: true } }, memo: true } },
          proposer: { select: { email: true } },
        } });
        await audit(tx, request.id, auth.memberId, 'ai.proposal.created', record.id, {
          transactionId: row.id, categoryId: record.categoryId, provider: record.provider, model: record.model,
        });
        created.push(record);
      }
      return { status: 201, body: { proposals: created } };
    });
  });

  app.get('/ai/proposals', async (request, reply) => read(settings, request, reply, async (db, auth) => ({
    proposals: await db.aiCategoryProposal.findMany({ where: { householdId: auth.householdId }, orderBy: { createdAt: 'desc' }, take: 100,
      include: { category: { select: { id: true, name: true, group: { select: { name: true } } } },
        proposer: { select: { email: true } },
        transaction: { select: { id: true, version: true, date: true, amountCents: true, currency: true,
          payee: { select: { name: true } }, memo: true, category: { select: { id: true, name: true } } } },
        },
    }),
  })));

  app.post<{ Params: Static<typeof proposalParams>; Body: Static<typeof acceptBody> }>('/ai/proposals/:id/accept',
    { schema: { params: proposalParams, body: acceptBody } }, (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      const proposal = await tx.aiCategoryProposal.findFirst({ where: { id: request.params.id, householdId: auth.householdId, status: 'PENDING' } });
      if (!proposal) throw new Problem(404, 'proposal_missing');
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
      await tx.aiCategoryProposal.update({ where: { id: proposal.id }, data: { status: 'ACCEPTED', reviewedBy: auth.memberId, reviewedAt: new Date() } });
      await audit(tx, request.id, auth.memberId, 'budget.transaction.categorized', updated.id,
        { categoryId: category.id, aiProposalId: proposal.id });
      await audit(tx, request.id, auth.memberId, 'ai.proposal.accepted', proposal.id, { transactionId: updated.id, categoryId: category.id });
      return { status: 200, body: { id: updated.id, version: updated.version, category: updated.category } };
    }));

  app.post<{ Params: Static<typeof proposalParams> }>('/ai/proposals/:id/reject', { schema: { params: proposalParams, body: Type.Object({}, strict) } },
    (request, reply) => write(settings, request, reply, false, async (tx, auth) => {
      const proposal = await tx.aiCategoryProposal.findFirst({ where: { id: request.params.id, householdId: auth.householdId, status: 'PENDING' } });
      if (!proposal) throw new Problem(404, 'proposal_missing');
      await tx.aiCategoryProposal.update({ where: { id: proposal.id }, data: { status: 'REJECTED', reviewedBy: auth.memberId, reviewedAt: new Date() } });
      await audit(tx, request.id, auth.memberId, 'ai.proposal.rejected', proposal.id, { transactionId: proposal.transactionId });
      return { status: 200, body: { id: proposal.id, status: 'REJECTED' } };
    }));

  app.post<{ Params: Static<typeof proposalParams>; Body: Static<typeof ruleBody> }>('/ai/proposals/:id/rule',
    { schema: { params: proposalParams, body: ruleBody } }, (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      const proposal = await tx.aiCategoryProposal.findFirst({ where: { id: request.params.id, householdId: auth.householdId, status: 'ACCEPTED' },
        include: { transaction: { select: { payeeId: true, memo: true, categoryId: true } } } });
      if (!proposal) throw new Problem(409, 'proposal_must_be_accepted');
      if (proposal.transaction.categoryId !== proposal.categoryId) throw new Problem(409, 'rule_unavailable');
      const matcher = proposal.transaction.payeeId ? { payeeId: proposal.transaction.payeeId, matchMemo: null }
        : proposal.transaction.memo?.trim() ? { payeeId: null, matchMemo: proposal.transaction.memo.trim() } : null;
      if (!matcher) throw new Problem(409, 'rule_unavailable');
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
