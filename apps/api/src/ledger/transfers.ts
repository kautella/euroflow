import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '../generated/prisma/client.js';
import type { DB, LedgerSettings } from './http.js';
import {
  day, id, memo as memoField, positiveMoney, Problem, strict, version, write,
} from './http.js';
import {
  audit, entryInclude, entryView, lockAccount, parseDay, requireOpenEntryDate, transferView,
} from './shared.js';

const transferLegs = { legs: { include: entryInclude } } satisfies Prisma.TransferInclude;
type TransferWithLegs = Prisma.TransferGetPayload<{ include: typeof transferLegs }>;

const legFields = {
  fromDate: Type.Optional(day),
  toDate: Type.Optional(day),
  cleared: Type.Optional(Type.Boolean()),
  fromCleared: Type.Optional(Type.Boolean()),
  toCleared: Type.Optional(Type.Boolean()),
};

const create = Type.Object({
  fromAccountId: id,
  toAccountId: id,
  date: day,
  amountCents: positiveMoney,
  memo: Type.Optional(Type.Union([memoField, Type.Null()])),
  ...legFields,
}, strict);
const change = Type.Object({
  version,
  fromAccountId: Type.Optional(id),
  toAccountId: Type.Optional(id),
  date: Type.Optional(day),
  amountCents: Type.Optional(positiveMoney),
  memo: Type.Optional(Type.Union([memoField, Type.Null()])),
  ...legFields,
}, strict);
const remove = Type.Object({ version }, strict);
const params = Type.Object({ id }, strict);

function cleanMemo(value: string | null | undefined) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return value.trim() || null;
}

function detail(transfer: TransferWithLegs) {
  return {
    ...transferView(transfer),
    entries: transfer.legs.map(entryView),
  };
}

async function lockAccounts(tx: DB, householdId: number, ids: string[]) {
  const locked = new Map<string, Awaited<ReturnType<typeof lockAccount>>>();
  for (const id of [...new Set(ids)].sort()) {
    locked.set(id, await lockAccount(tx, householdId, id));
  }
  return locked;
}

function requireDifferentAccounts(from: string, to: string) {
  if (from === to) throw new Problem(400, 'transfer_accounts');
}

async function lockTransfer(tx: DB, householdId: number, id: string, version: number,
  proposed: { fromAccountId?: string; toAccountId?: string } = {}) {
  const where = { id, householdId };
  const located = await tx.transfer.findFirst({
    where, select: { fromAccountId: true, toAccountId: true },
  });
  if (!located) throw new Problem(404, 'transfer_missing');
  const from = proposed.fromAccountId?.toLowerCase() ?? located.fromAccountId;
  const to = proposed.toAccountId?.toLowerCase() ?? located.toAccountId;
  const accounts = await lockAccounts(tx, householdId, [located.fromAccountId, located.toAccountId, from, to]);
  const current = await tx.transfer.findFirst({ where, include: transferLegs });
  if (!current) throw new Problem(404, 'transfer_missing');
  if (current.version !== version || !accounts.has(current.fromAccountId) || !accounts.has(current.toAccountId)) {
    throw new Problem(409, 'stale_record', { version: current.version });
  }
  requireDifferentAccounts(from, to);
  return { current, from: accounts.get(from)!, to: accounts.get(to)! };
}

async function checkLegChange(tx: DB, leg: TransferWithLegs['legs'][number],
  next?: { accountId: string; date: Date; cleared: boolean }) {
  if (leg.lockedAt) throw new Problem(409, 'entry_locked');
  await requireOpenEntryDate(tx, leg.accountId, leg.date, leg.cleared);
  if (next && (next.accountId !== leg.accountId || next.date.getTime() !== leg.date.getTime()
    || next.cleared !== leg.cleared)) {
    await requireOpenEntryDate(tx, next.accountId, next.date, next.cleared);
  }
}

export function transferRoutes(app: FastifyInstance, settings: LedgerSettings) {
  app.post<{ Body: Static<typeof create> }>('/transfers', {
    schema: { body: create },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const body = request.body;
    const fromId = body.fromAccountId.toLowerCase();
    const toId = body.toAccountId.toLowerCase();
    requireDifferentAccounts(fromId, toId);
    const accounts = await lockAccounts(tx, auth.householdId, [fromId, toId]);
    const from = accounts.get(fromId)!;
    const to = accounts.get(toId)!;
    if (from.currency !== to.currency) throw new Problem(400, 'currency_mismatch');
    const date = parseDay(body.date);
    const memo = cleanMemo(body.memo) ?? null;
    const fromDate = body.fromDate === undefined ? date : parseDay(body.fromDate);
    const toDate = body.toDate === undefined ? date : parseDay(body.toDate);
    const fromCleared = body.fromCleared ?? body.cleared ?? false;
    const toCleared = body.toCleared ?? body.cleared ?? false;
    await requireOpenEntryDate(tx, from.id, fromDate, fromCleared);
    await requireOpenEntryDate(tx, to.id, toDate, toCleared);
    const transfer = await tx.transfer.create({
      data: {
        householdId: auth.householdId,
        fromAccountId: from.id,
        toAccountId: to.id,
        date,
        amountCents: body.amountCents,
        currency: from.currency,
        memo,
        createdBy: auth.memberId,
        legs: {
          create: [
            {
              householdId: auth.householdId,
              accountId: from.id,
              date: fromDate,
              amountCents: -body.amountCents,
              currency: from.currency,
              memo,
              cleared: fromCleared,
              createdBy: auth.memberId,
            },
            {
              householdId: auth.householdId,
              accountId: to.id,
              date: toDate,
              amountCents: body.amountCents,
              currency: to.currency,
              memo,
              cleared: toCleared,
              createdBy: auth.memberId,
            },
          ],
        },
      },
      include: transferLegs,
    });
    await audit(tx, request.id, auth.memberId, 'transfer.created', transfer.id);
    return { status: 201, body: detail(transfer) };
  }));

  app.patch<{ Params: Static<typeof params>; Body: Static<typeof change> }>('/transfers/:id', {
    schema: { params, body: change },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const body = request.body;
    const { current, from, to } = await lockTransfer(tx, auth.householdId, request.params.id, body.version, body);
    if (from.currency !== to.currency) throw new Problem(400, 'currency_mismatch');
    const amountCents = body.amountCents ?? current.amountCents;
    const date = body.date !== undefined ? parseDay(body.date) : current.date;
    const memo = body.memo !== undefined ? cleanMemo(body.memo) : current.memo;
    const fromLeg = current.legs.find(leg => leg.accountId === current.fromAccountId);
    const toLeg = current.legs.find(leg => leg.accountId === current.toAccountId);
    if (!fromLeg || !toLeg || current.legs.length !== 2) throw new Problem(409, 'transfer_corrupt');
    const common = { currency: from.currency, memo };
    const defaultLegDate = (legDate: Date) => legDate.getTime() === current.date.getTime() ? date : legDate;
    const sharedChange = from.id !== current.fromAccountId || to.id !== current.toAccountId
      || amountCents !== current.amountCents || date.getTime() !== current.date.getTime() || memo !== current.memo;
    const legs = [
      { leg: fromLeg, next: {
        ...common,
        accountId: from.id,
        date: body.fromDate === undefined ? defaultLegDate(fromLeg.date) : parseDay(body.fromDate),
        amountCents: -amountCents,
        cleared: body.fromCleared ?? body.cleared ?? fromLeg.cleared,
      } },
      { leg: toLeg, next: {
        ...common,
        accountId: to.id,
        date: body.toDate === undefined ? defaultLegDate(toLeg.date) : parseDay(body.toDate),
        amountCents,
        cleared: body.toCleared ?? body.cleared ?? toLeg.cleared,
      } },
    ].filter(({ leg, next }) => sharedChange || leg.cleared !== next.cleared
      || leg.date.getTime() !== next.date.getTime());

    if (legs.length === 0) return { status: 200, body: detail(current) };
    for (const { leg, next } of legs) await checkLegChange(tx, leg, next);
    for (const { leg, next } of legs) {
      await tx.transaction.update({
        where: { id: leg.id },
        data: { ...next, version: { increment: 1 } },
      });
    }
    const transfer = await tx.transfer.update({
      where: { id: current.id },
      data: { ...common, date, fromAccountId: from.id, toAccountId: to.id, amountCents, version: { increment: 1 } },
      include: transferLegs,
    });
    await audit(tx, request.id, auth.memberId, 'transfer.updated', transfer.id);
    return { status: 200, body: detail(transfer) };
  }));

  app.delete<{ Params: Static<typeof params>; Body: Static<typeof remove> }>('/transfers/:id', {
    schema: { params, body: remove },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const { current } = await lockTransfer(tx, auth.householdId, request.params.id, request.body.version);
    for (const leg of current.legs) await checkLegChange(tx, leg);
    await tx.transaction.deleteMany({ where: { transferId: current.id } });
    await tx.transfer.delete({ where: { id: current.id } });
    await audit(tx, request.id, auth.memberId, 'transfer.deleted', current.id);
    return { status: 204 };
  }));
}
