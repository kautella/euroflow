import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { LedgerSettings } from './http.js';
import { day, id, money, Problem, strict, version, write } from './http.js';
import { audit, isoDay, latestLockedStatement, lockAccount, parseDay, reconciliationView } from './shared.js';

const create = Type.Object({
  accountId: id,
  statementDate: day,
  statementBalanceCents: money,
}, strict);
const reopen = Type.Object({ version }, strict);
const params = Type.Object({ id }, strict);

export function reconciliationRoutes(app: FastifyInstance, settings: LedgerSettings) {
  app.post<{ Body: Static<typeof create> }>('/reconciliations', {
    schema: { body: create },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const body = request.body;
    const account = await lockAccount(tx, auth.householdId, body.accountId);
    const statementDate = parseDay(body.statementDate);
    const latest = await latestLockedStatement(tx, account.id);
    if (latest && statementDate <= latest.statementDate) {
      throw new Problem(409, 'reconciliation_order', { latestStatementDate: isoDay(latest.statementDate) });
    }
    const cleared = await tx.transaction.aggregate({
      where: {
        householdId: auth.householdId,
        accountId: account.id,
        cleared: true,
        date: { lte: statementDate },
      },
      _sum: { amountCents: true },
    });
    const clearedBalanceCents = account.openingBalanceCents + (cleared._sum.amountCents ?? 0);
    const differenceCents = body.statementBalanceCents - clearedBalanceCents;
    if (differenceCents !== 0) {
      throw new Problem(409, 'reconciliation_mismatch', {
        differenceCents,
        clearedBalanceCents,
        openingBalanceCents: account.openingBalanceCents,
        statementBalanceCents: body.statementBalanceCents,
      });
    }
    const unlocked = await tx.transaction.findMany({
      where: {
        householdId: auth.householdId,
        accountId: account.id,
        cleared: true,
        date: { lte: statementDate },
        reconciliationId: null,
      },
      select: { id: true },
    });
    const now = new Date();
    const record = await tx.reconciliation.create({
      data: {
        householdId: auth.householdId,
        accountId: account.id,
        statementDate,
        statementBalanceCents: body.statementBalanceCents,
        openingBalanceCents: account.openingBalanceCents,
        clearedBalanceCents,
        differenceCents: 0,
        status: 'LOCKED',
        lockedEntryCount: unlocked.length,
        createdBy: auth.memberId,
      },
    });
    if (unlocked.length) {
      await tx.transaction.updateMany({
        where: { id: { in: unlocked.map(entry => entry.id) } },
        data: { reconciliationId: record.id, lockedAt: now, version: { increment: 1 } },
      });
    }
    await audit(tx, request.id, auth.memberId, 'reconciliation.locked', record.id);
    return { status: 201, body: reconciliationView(record) };
  }));

  app.post<{ Params: Static<typeof params>; Body: Static<typeof reopen> }>('/reconciliations/:id/reopen', {
    schema: { params, body: reopen },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const located = await tx.reconciliation.findFirst({
      where: { id: request.params.id, householdId: auth.householdId },
      select: { accountId: true },
    });
    if (!located) throw new Problem(404, 'reconciliation_missing');
    await lockAccount(tx, auth.householdId, located.accountId);
    const current = await tx.reconciliation.findUniqueOrThrow({ where: { id: request.params.id } });
    if (current.version !== request.body.version) {
      throw new Problem(409, 'stale_record', { version: current.version });
    }
    if (current.status === 'REOPENED') throw new Problem(409, 'already_reopened');
    const latest = await latestLockedStatement(tx, current.accountId);
    if (latest && latest.id !== current.id) {
      throw new Problem(409, 'reopen_order', { latestStatementDate: isoDay(latest.statementDate) });
    }
    await tx.transaction.updateMany({
      where: { reconciliationId: current.id },
      data: { reconciliationId: null, lockedAt: null, version: { increment: 1 } },
    });
    const now = new Date();
    const record = await tx.reconciliation.update({
      where: { id: current.id },
      data: {
        status: 'REOPENED',
        reopenedAt: now,
        reopenedBy: auth.memberId,
        version: { increment: 1 },
      },
    });
    await audit(tx, request.id, auth.memberId, 'reconciliation.reopened', record.id);
    return { status: 200, body: reconciliationView(record) };
  }));
}
