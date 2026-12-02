import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { DB, LedgerSettings } from './http.js';
import {
  day, id, memo as memoField, nonZeroMoney, Problem, strict, version, write,
} from './http.js';
import {
  audit, entryInclude, entryView, lockAccount, parseDay, requireOpenEntryDate, requirePayee, splitTotal, trimmed,
} from './shared.js';

const split = Type.Object({
  amountCents: nonZeroMoney,
  payeeId: Type.Optional(Type.Union([id, Type.Null()])),
  categoryId: Type.Optional(Type.Union([id, Type.Null()])),
  memo: Type.Optional(Type.Union([Type.String({ maxLength: 280 }), Type.Null()])),
}, strict);

const splits = Type.Optional(Type.Union([
  Type.Array(split, { minItems: 1, maxItems: 50 }),
  Type.Null(),
]));

const create = Type.Object({
  accountId: id,
  date: day,
  amountCents: nonZeroMoney,
  payeeId: Type.Optional(Type.Union([id, Type.Null()])),
  categoryId: Type.Optional(Type.Union([id, Type.Null()])),
  memo: Type.Optional(Type.Union([memoField, Type.Null()])),
  cleared: Type.Optional(Type.Boolean()),
  splits,
}, strict);

const change = Type.Object({
  version,
  date: Type.Optional(day),
  amountCents: Type.Optional(nonZeroMoney),
  payeeId: Type.Optional(Type.Union([id, Type.Null()])),
  categoryId: Type.Optional(Type.Union([id, Type.Null()])),
  memo: Type.Optional(Type.Union([memoField, Type.Null()])),
  cleared: Type.Optional(Type.Boolean()),
  splits,
}, strict);

const remove = Type.Object({ version }, strict);
const params = Type.Object({ id }, strict);

type SplitInput = Static<typeof split>;

function cleanMemo(value: string | null | undefined) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return value.trim() || null;
}

async function splitRows(tx: DB, householdId: number, input: SplitInput[] | null | undefined, amountCents: number) {
  if (input === undefined) return undefined;
  if (input === null) return null;
  if (splitTotal(input) !== amountCents) {
    throw new Problem(400, 'splits_mismatch', { differenceCents: amountCents - splitTotal(input) });
  }
  for (const line of input) {
    if (line.amountCents === 0) throw new Problem(400, 'invalid_money');
    if (line.payeeId) await requirePayee(tx, householdId, line.payeeId);
    if (line.categoryId && !await tx.budgetCategory.findFirst({
      where: { id: line.categoryId, householdId }, select: { id: true },
    })) throw new Problem(404, 'category_missing');
  }
  return input.map(line => ({
    amountCents: line.amountCents,
    payeeId: line.payeeId ?? null,
    categoryId: line.categoryId ?? null,
    memo: cleanMemo(line.memo) ?? null,
  }));
}

export function transactionRoutes(app: FastifyInstance, settings: LedgerSettings) {
  app.post<{ Body: Static<typeof create> }>('/transactions', {
    schema: { body: create },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const body = request.body;
    if (body.amountCents === 0) throw new Problem(400, 'invalid_money');
    if (body.splits && body.categoryId) throw new Problem(400, 'category_split_conflict');
    const account = await lockAccount(tx, auth.householdId, body.accountId);
    const date = parseDay(body.date);
    const cleared = body.cleared ?? false;
    await requireOpenEntryDate(tx, account.id, date, cleared);
    if (body.payeeId) await requirePayee(tx, auth.householdId, body.payeeId);
    if (body.categoryId && !await tx.budgetCategory.findFirst({
      where: { id: body.categoryId, householdId: auth.householdId }, select: { id: true },
    })) throw new Problem(404, 'category_missing');
    const rows = await splitRows(tx, auth.householdId, body.splits, body.amountCents);
    const memo = cleanMemo(body.memo) ?? null;
    const rule = !body.categoryId && !rows
      ? (body.payeeId ? await tx.aiCategoryRule.findFirst({ where: { householdId: auth.householdId, payeeId: body.payeeId } }) : null)
        ?? (memo ? await tx.aiCategoryRule.findFirst({ where: { householdId: auth.householdId, matchMemo: memo } }) : null)
      : null;
    const entry = await tx.transaction.create({
      data: {
        householdId: auth.householdId,
        accountId: account.id,
        date,
        amountCents: body.amountCents,
        currency: account.currency,
        payeeId: body.payeeId ?? null,
        categoryId: body.categoryId ?? rule?.categoryId ?? null,
        memo,
        cleared,
        createdBy: auth.memberId,
        ...(rows ? { splits: { create: rows } } : {}),
      },
      include: entryInclude,
    });
    await audit(tx, request.id, auth.memberId, 'transaction.created', entry.id,
      rule ? { categoryRuleId: rule.id, categoryId: rule.categoryId, appliesTo: 'future_transaction' } : undefined);
    return { status: 201, body: entryView(entry) };
  }));

  app.patch<{ Params: Static<typeof params>; Body: Static<typeof change> }>('/transactions/:id', {
    schema: { params, body: change },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const located = await tx.transaction.findFirst({
      where: { id: request.params.id, householdId: auth.householdId },
      select: { accountId: true },
    });
    if (!located) throw new Problem(404, 'entry_missing');
    await lockAccount(tx, auth.householdId, located.accountId);
    const current = await tx.transaction.findUnique({
      where: { id: request.params.id },
      include: { splits: { select: { id: true } } },
    });
    if (!current) throw new Problem(404, 'entry_missing');
    if (current.transferId) throw new Problem(409, 'transfer_entry');
    if (current.lockedAt) throw new Problem(409, 'entry_locked');
    if (current.version !== request.body.version) {
      throw new Problem(409, 'stale_record', { version: current.version });
    }
    const body = request.body;
    if (body.splits && body.categoryId) throw new Problem(400, 'category_split_conflict');
    const amountCents = body.amountCents ?? current.amountCents;
    if (amountCents === 0) throw new Problem(400, 'invalid_money');
    if (body.amountCents !== undefined && current.splits.length > 0 && body.splits === undefined) {
      throw new Problem(400, 'splits_required');
    }
    if (body.payeeId !== undefined && body.payeeId !== null) {
      await requirePayee(tx, auth.householdId, body.payeeId);
    }
    if (body.categoryId !== undefined && body.categoryId !== null
      && !await tx.budgetCategory.findFirst({ where: { id: body.categoryId, householdId: auth.householdId }, select: { id: true } })) {
      throw new Problem(404, 'category_missing');
    }
    const date = body.date === undefined ? current.date : parseDay(body.date);
    const cleared = body.cleared ?? current.cleared;
    const memo = body.memo === undefined ? current.memo : cleanMemo(body.memo);
    if (current.kind === 'ADJUSTMENT') trimmed(memo ?? '');
    await requireOpenEntryDate(tx, current.accountId, current.date, current.cleared);
    if (date.getTime() !== current.date.getTime() || cleared !== current.cleared) {
      await requireOpenEntryDate(tx, current.accountId, date, cleared);
    }
    const rows = await splitRows(tx, auth.householdId, body.splits, amountCents);
    const entry = await tx.transaction.update({
      where: { id: current.id },
      data: {
        ...(body.date !== undefined ? { date } : {}),
        ...(body.amountCents !== undefined ? { amountCents } : {}),
        ...(body.payeeId !== undefined ? { payeeId: body.payeeId } : {}),
        ...(rows ? { categoryId: null }
          : body.splits === null ? { categoryId: body.categoryId ?? null }
            : body.categoryId !== undefined ? { categoryId: body.categoryId } : {}),
        ...(body.memo !== undefined ? { memo } : {}),
        ...(body.cleared !== undefined ? { cleared: body.cleared } : {}),
        ...(rows === null ? { splits: { deleteMany: {} } } : {}),
        ...(rows ? { splits: { deleteMany: {}, create: rows } } : {}),
        version: { increment: 1 },
      },
      include: entryInclude,
    });
    await audit(tx, request.id, auth.memberId, 'transaction.updated', entry.id);
    return { status: 200, body: entryView(entry) };
  }));

  app.delete<{ Params: Static<typeof params>; Body: Static<typeof remove> }>('/transactions/:id', {
    schema: { params, body: remove },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const located = await tx.transaction.findFirst({
      where: { id: request.params.id, householdId: auth.householdId },
      select: { accountId: true },
    });
    if (!located) throw new Problem(404, 'entry_missing');
    await lockAccount(tx, auth.householdId, located.accountId);
    const current = await tx.transaction.findUnique({ where: { id: request.params.id } });
    if (!current) throw new Problem(404, 'entry_missing');
    if (current.transferId) throw new Problem(409, 'transfer_entry');
    if (current.lockedAt) throw new Problem(409, 'entry_locked');
    if (current.version !== request.body.version) {
      throw new Problem(409, 'stale_record', { version: current.version });
    }
    await requireOpenEntryDate(tx, current.accountId, current.date, current.cleared);
    await tx.transaction.delete({ where: { id: current.id } });
    await audit(tx, request.id, auth.memberId, 'transaction.deleted', current.id);
    return { status: 204 };
  }));
}
