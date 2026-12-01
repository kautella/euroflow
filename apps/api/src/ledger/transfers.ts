import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '../generated/prisma/client.js';
import type { LedgerSettings } from './http.js';
import {
  day, id, memo as memoField, positiveMoney, Problem, strict, version, write,
} from './http.js';
import {
  audit, entryInclude, entryView, lockAccount, parseDay, transferView,
} from './shared.js';

const transferLegs = { legs: { include: entryInclude } } satisfies Prisma.TransferInclude;
type TransferWithLegs = Prisma.TransferGetPayload<{ include: typeof transferLegs }>;

const create = Type.Object({
  fromAccountId: id,
  toAccountId: id,
  date: day,
  amountCents: positiveMoney,
  memo: Type.Optional(Type.Union([memoField, Type.Null()])),
  cleared: Type.Optional(Type.Boolean()),
}, strict);
const change = Type.Object({
  version,
  fromAccountId: Type.Optional(id),
  toAccountId: Type.Optional(id),
  date: Type.Optional(day),
  amountCents: Type.Optional(positiveMoney),
  memo: Type.Optional(Type.Union([memoField, Type.Null()])),
  cleared: Type.Optional(Type.Boolean()),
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

async function lockPair(tx: Parameters<typeof lockAccount>[0], householdId: number, left: string, right: string) {
  if (left === right) throw new Problem(400, 'transfer_accounts');
  const [first, second] = [left, right].sort();
  const a = await lockAccount(tx, householdId, first);
  const b = await lockAccount(tx, householdId, second);
  return left === a.id ? { from: a, to: b } : { from: b, to: a };
}

export function transferRoutes(app: FastifyInstance, settings: LedgerSettings) {
  app.post<{ Body: Static<typeof create> }>('/transfers', {
    schema: { body: create },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const body = request.body;
    const accounts = await lockPair(tx, auth.householdId, body.fromAccountId, body.toAccountId);
    if (accounts.from.currency !== accounts.to.currency) throw new Problem(400, 'currency_mismatch');
    const date = parseDay(body.date);
    const memo = cleanMemo(body.memo) ?? null;
    const cleared = body.cleared ?? false;
    const transfer = await tx.transfer.create({
      data: {
        householdId: auth.householdId,
        fromAccountId: accounts.from.id,
        toAccountId: accounts.to.id,
        date,
        amountCents: body.amountCents,
        currency: accounts.from.currency,
        memo,
        cleared,
        createdBy: auth.memberId,
        legs: {
          create: [
            {
              householdId: auth.householdId,
              accountId: accounts.from.id,
              date,
              amountCents: -body.amountCents,
              currency: accounts.from.currency,
              memo,
              cleared,
              createdBy: auth.memberId,
            },
            {
              householdId: auth.householdId,
              accountId: accounts.to.id,
              date,
              amountCents: body.amountCents,
              currency: accounts.to.currency,
              memo,
              cleared,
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
    const located = await tx.transfer.findFirst({
      where: { id: request.params.id, householdId: auth.householdId },
      select: { fromAccountId: true, toAccountId: true },
    });
    if (!located) throw new Problem(404, 'transfer_missing');
    await lockPair(tx, auth.householdId, located.fromAccountId, located.toAccountId);
    const current = await tx.transfer.findUniqueOrThrow({
      where: { id: request.params.id },
      include: transferLegs,
    });
    if (current.version !== request.body.version) {
      throw new Problem(409, 'stale_record', { version: current.version });
    }
    if (current.legs.some(leg => leg.lockedAt)) throw new Problem(409, 'entry_locked');
    const body = request.body;
    const fromAccountId = body.fromAccountId ?? current.fromAccountId;
    const toAccountId = body.toAccountId ?? current.toAccountId;
    const accounts = await lockPair(tx, auth.householdId, fromAccountId, toAccountId);
    if (accounts.from.currency !== accounts.to.currency) throw new Problem(400, 'currency_mismatch');
    const amountCents = body.amountCents ?? current.amountCents;
    const date = body.date !== undefined ? parseDay(body.date) : current.date;
    const memo = body.memo !== undefined ? cleanMemo(body.memo) : current.memo;
    const cleared = body.cleared ?? current.cleared;
    const fromLeg = current.legs.find(leg => leg.accountId === current.fromAccountId);
    const toLeg = current.legs.find(leg => leg.accountId === current.toAccountId);
    if (!fromLeg || !toLeg || fromLeg.id === toLeg.id) throw new Problem(409, 'transfer_corrupt');
    const transfer = await tx.transfer.update({
      where: { id: current.id },
      data: {
        fromAccountId: accounts.from.id,
        toAccountId: accounts.to.id,
        date,
        amountCents,
        currency: accounts.from.currency,
        memo,
        cleared,
        version: { increment: 1 },
      },
      include: transferLegs,
    });
    const legData = {
      date,
      currency: accounts.from.currency,
      memo,
      cleared,
      version: { increment: 1 },
    };
    await tx.transaction.update({
      where: { id: fromLeg.id },
      data: { ...legData, accountId: accounts.from.id, amountCents: -amountCents },
    });
    await tx.transaction.update({
      where: { id: toLeg.id },
      data: { ...legData, accountId: accounts.to.id, amountCents },
    });
    await audit(tx, request.id, auth.memberId, 'transfer.updated', transfer.id);
    const refreshed = await tx.transfer.findUniqueOrThrow({
      where: { id: transfer.id }, include: transferLegs,
    });
    return { status: 200, body: detail(refreshed) };
  }));

  app.delete<{ Params: Static<typeof params>; Body: Static<typeof remove> }>('/transfers/:id', {
    schema: { params, body: remove },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const located = await tx.transfer.findFirst({
      where: { id: request.params.id, householdId: auth.householdId },
      select: { fromAccountId: true, toAccountId: true },
    });
    if (!located) throw new Problem(404, 'transfer_missing');
    await lockPair(tx, auth.householdId, located.fromAccountId, located.toAccountId);
    const current = await tx.transfer.findUniqueOrThrow({
      where: { id: request.params.id }, include: transferLegs,
    });
    if (current.version !== request.body.version) {
      throw new Problem(409, 'stale_record', { version: current.version });
    }
    if (current.legs.some(leg => leg.lockedAt)) throw new Problem(409, 'entry_locked');
    await tx.transaction.deleteMany({ where: { transferId: current.id } });
    await tx.transfer.delete({ where: { id: current.id } });
    await audit(tx, request.id, auth.memberId, 'transfer.deleted', current.id);
    return { status: 204 };
  }));
}
