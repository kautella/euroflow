import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { reject } from '../access/http.js';
import type { LedgerSettings } from './http.js';
import {
  accountType, currency, day, id, money, name, nonZeroMoney, Problem, read, strict, version, write,
} from './http.js';
import {
  accountView, audit, balances, entryInclude, entryView, lockAccount, parseDay, reconciliationView,
  requireOpenEntryDate, totalsFor, trimmed,
} from './shared.js';

const create = Type.Object({
  name, type: accountType, currency,
  openingBalanceCents: Type.Optional(money),
}, strict);
const change = Type.Object({
  version,
  name: Type.Optional(name),
  type: Type.Optional(accountType),
  currency: Type.Optional(currency),
  openingBalanceCents: Type.Optional(money),
}, strict);
const remove = Type.Object({ version }, strict);
const params = Type.Object({ id }, strict);
const adjustment = Type.Object({
  date: day,
  amountCents: nonZeroMoney,
  memo: Type.String({ minLength: 1, maxLength: 500 }),
}, strict);

export function accountRoutes(app: FastifyInstance, settings: LedgerSettings) {
  app.get('/accounts', async (request, reply) => read(settings, request, reply, async (db, auth) => {
    const accounts = await db.account.findMany({
      where: { householdId: auth.householdId },
      orderBy: [{ name: 'asc' }],
    });
    const totals = await balances(db, auth.householdId, accounts.map(account => account.id));
    return accounts.map(account => accountView(account, totalsFor(totals, account.id)));
  }));

  app.post<{ Body: Static<typeof create> }>('/accounts', {
    schema: { body: create },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const body = request.body;
    const account = await tx.account.create({
      data: {
        householdId: auth.householdId,
        name: trimmed(body.name),
        type: body.type,
        currency: body.currency,
        openingBalanceCents: body.openingBalanceCents ?? 0,
      },
    });
    await audit(tx, request.id, auth.memberId, 'account.created', account.id);
    return { status: 201, body: accountView(account, { balanceCents: 0, clearedBalanceCents: 0 }) };
  }));

  app.get<{ Params: Static<typeof params> }>('/accounts/:id', {
    schema: { params },
  }, async (request, reply) => read(settings, request, reply, async (db, auth) => {
    const account = await db.account.findFirst({
      where: { id: request.params.id, householdId: auth.householdId },
    });
    if (!account) return reject(reply, 404, 'account_missing');
    const [totals, entries, reconciliations] = await Promise.all([
      balances(db, auth.householdId, [account.id]),
      db.transaction.findMany({
        where: { householdId: auth.householdId, accountId: account.id },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        include: entryInclude,
      }),
      db.reconciliation.findMany({
        where: { householdId: auth.householdId, accountId: account.id },
        orderBy: [{ statementDate: 'desc' }, { createdAt: 'desc' }],
      }),
    ]);
    return {
      account: accountView(account, totalsFor(totals, account.id)),
      entries: entries.map(entryView),
      reconciliations: reconciliations.map(reconciliationView),
    };
  }));

  app.patch<{ Params: Static<typeof params>; Body: Static<typeof change> }>('/accounts/:id', {
    schema: { params, body: change },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const current = await lockAccount(tx, auth.householdId, request.params.id);
    if (current.version !== request.body.version) {
      throw new Problem(409, 'stale_record', { version: current.version });
    }
    const body = request.body;
    const changesCurrency = body.currency !== undefined && body.currency !== current.currency;
    const changesOpening = body.openingBalanceCents !== undefined
      && body.openingBalanceCents !== current.openingBalanceCents;
    if (changesCurrency || changesOpening) {
      const [entries, reconciled] = await Promise.all([
        tx.transaction.count({ where: { accountId: current.id } }),
        tx.reconciliation.count({ where: { accountId: current.id } }),
      ]);
      if (changesCurrency && entries > 0) throw new Problem(409, 'account_in_use');
      if (changesOpening && reconciled > 0) throw new Problem(409, 'account_reconciled');
    }
    const account = await tx.account.update({
      where: { id: current.id },
      data: {
        ...(body.name !== undefined ? { name: trimmed(body.name) } : {}),
        ...(body.type !== undefined ? { type: body.type } : {}),
        ...(body.currency !== undefined ? { currency: body.currency } : {}),
        ...(body.openingBalanceCents !== undefined ? { openingBalanceCents: body.openingBalanceCents } : {}),
        version: { increment: 1 },
      },
    });
    await audit(tx, request.id, auth.memberId, 'account.updated', account.id);
    const totals = await balances(tx, auth.householdId, [account.id]);
    return { status: 200, body: accountView(account, totalsFor(totals, account.id)) };
  }));

  app.delete<{ Params: Static<typeof params>; Body: Static<typeof remove> }>('/accounts/:id', {
    schema: { params, body: remove },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const current = await lockAccount(tx, auth.householdId, request.params.id);
    if (current.version !== request.body.version) {
      throw new Problem(409, 'stale_record', { version: current.version });
    }
    const [entries, transfers, reconciliations, recurringTemplates, bankMappings] = await Promise.all([
      tx.transaction.count({ where: { accountId: current.id } }),
      tx.transfer.count({ where: { OR: [{ fromAccountId: current.id }, { toAccountId: current.id }] } }),
      tx.reconciliation.count({ where: { accountId: current.id } }),
      tx.recurringTemplate.count({ where: { accountId: current.id } }),
      tx.bankAccountMap.count({ where: { accountId: current.id } }),
    ]);
    if (entries + transfers + reconciliations > 0) throw new Problem(409, 'account_in_use');
    if (recurringTemplates) throw new Problem(409, 'account_has_recurring_templates', { count: recurringTemplates });
    if (bankMappings) throw new Problem(409, 'account_has_bank_mappings', { count: bankMappings });
    await tx.account.delete({ where: { id: current.id } });
    await audit(tx, request.id, auth.memberId, 'account.deleted', current.id);
    return { status: 204 };
  }));

  // An explicit adjustment is the only sanctioned way to move a register to a
  // statement balance outside ordinary entries. It is cleared so the next
  // reconciliation includes it, and it always carries a written reason.
  app.post<{ Params: Static<typeof params>; Body: Static<typeof adjustment> }>('/accounts/:id/adjustments', {
    schema: { params, body: adjustment },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const account = await lockAccount(tx, auth.householdId, request.params.id);
    if (request.body.amountCents === 0) throw new Problem(400, 'invalid_money');
    const date = parseDay(request.body.date);
    const reason = trimmed(request.body.memo);
    await requireOpenEntryDate(tx, account.id, date, true);
    const entry = await tx.transaction.create({
      data: {
        householdId: auth.householdId,
        accountId: account.id,
        date,
        amountCents: request.body.amountCents,
        currency: account.currency,
        memo: reason,
        cleared: true,
        kind: 'ADJUSTMENT',
        createdBy: auth.memberId,
      },
      include: entryInclude,
    });
    await audit(tx, request.id, auth.memberId, 'ledger.adjustment', entry.id);
    return { status: 201, body: entryView(entry) };
  }));
}
