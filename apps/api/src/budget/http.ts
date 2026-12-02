import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { record } from '../access/repository.js';
import { audit, isoDay, lockAccount, parseDay, trimmed, entryInclude, entryView } from '../ledger/shared.js';
import type { DB, LedgerSettings } from '../ledger/http.js';
import { id, money, Problem, read, strict, version, write } from '../ledger/http.js';
import { calculateBudget } from './math.js';

const monthField = Type.String({ pattern: '^(19|20)\\d\\d-(0[1-9]|1[0-2])$' });
const params = Type.Object({ month: monthField }, strict);
const groupParams = Type.Object({ id }, strict);
const categoryParams = Type.Object({ id }, strict);
const nameBody = Type.Object({ name: Type.String({ minLength: 1, maxLength: 120 }) }, strict);
const categoryBody = Type.Object({ groupId: id, name: Type.String({ minLength: 1, maxLength: 120 }) }, strict);
const assignmentBody = Type.Object({ version: Type.Integer({ minimum: 0, maximum: 2_147_483_647 }), amountCents: money }, strict);
const assignmentParams = Type.Object({ categoryId: id, month: monthField }, strict);
const splitCategory = Type.Object({ id, categoryId: Type.Union([id, Type.Null()]) }, strict);
const categorizeBody = Type.Union([
  Type.Object({ version, categoryId: Type.Union([id, Type.Null()]) }, strict),
  Type.Object({ version, splits: Type.Array(splitCategory, { minItems: 1, maxItems: 50 }) }, strict),
]);
const transactionParams = Type.Object({ id }, strict);

function currentMonth() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthDate(month: string) {
  return parseDay(`${month}-01`);
}

function monthAfter(month: string) {
  const first = monthDate(month);
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1));
}

function categoryName(name: string) {
  return trimmed(name).slice(0, 120);
}

async function buildBudget(db: PrismaClient | Prisma.TransactionClient, householdId: number, month: string) {
  const budget = await db.budget.findFirst({ where: { householdId } });
  if (!budget) throw new Problem(503, 'budget_unavailable');
  const startMonth = isoDay(budget.startMonth).slice(0, 7);
  if (month < startMonth) throw new Problem(400, 'before_budget_start', { startMonth });
  const end = monthAfter(month);
  const start = monthDate(startMonth);
  const selectedStart = monthDate(month);
  const [accounts, groups, before, historical, entries, assignments, settlementTotals, openingTransfers] = await Promise.all([
    db.account.findMany({ where: { householdId, currency: 'EUR' }, select: { id: true, name: true, openingBalanceCents: true, createdAt: true } }),
    db.budgetCategoryGroup.findMany({
      where: { householdId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      include: { categories: { orderBy: [{ position: 'asc' }, { createdAt: 'asc' }] } },
    }),
    db.transaction.aggregate({
      where: { householdId, date: { lt: start }, account: { currency: 'EUR' } },
      _sum: { amountCents: true },
    }),
    db.$queryRaw<{ month: Date; categoryId: string | null; kind: string; amountCents: bigint }[]>`
      WITH lines AS (
        SELECT date_trunc('month', t."date")::date AS "month",
          CASE WHEN split."id" IS NOT NULL THEN split."categoryId" ELSE t."categoryId" END AS "categoryId",
          CASE WHEN split."id" IS NOT NULL THEN split."amountCents" ELSE t."amountCents" END AS "amountCents"
        FROM "Transaction" AS t
        JOIN "Account" AS account ON account."id" = t."accountId"
        LEFT JOIN "TransactionSplit" AS split ON split."transactionId" = t."id"
        WHERE t."householdId" = ${householdId}
          AND account."currency" = 'EUR'
          AND t."transferId" IS NULL
          AND t."date" >= ${start}
          AND t."date" < ${end}
      ), classified AS (
        SELECT "month", "categoryId",
          CASE WHEN "categoryId" IS NOT NULL THEN 'category'
            WHEN "amountCents" > 0 THEN 'income' ELSE 'uncategorized' END AS "kind",
          "amountCents"
        FROM lines
      )
      SELECT "month", "categoryId", "kind", SUM("amountCents") AS "amountCents"
      FROM classified
      GROUP BY "month", "categoryId", "kind"
    `,
    db.transaction.findMany({
      where: { householdId, transferId: null, date: { gte: selectedStart, lt: end }, account: { currency: 'EUR' } },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      include: { account: { select: { id: true, name: true } }, ...entryInclude },
    }),
    db.budgetAssignment.findMany({ where: { month: { gte: start, lt: end }, category: { householdId } } }),
    db.$queryRaw<{ month: Date; amountCents: bigint }[]>`
      SELECT date_trunc('month', later."date")::date AS "month", SUM(later."amountCents") AS "amountCents"
      FROM "Transaction" AS later
      JOIN "Transfer" AS transfer ON transfer."id" = later."transferId"
      WHERE later."householdId" = ${householdId}
        AND transfer."currency" = 'EUR'
        AND later."date" >= ${start}
        AND later."date" < ${end}
        AND EXISTS (
          SELECT 1 FROM "Transaction" AS earlier
          WHERE earlier."transferId" = later."transferId" AND earlier."date" < ${start}
        )
      GROUP BY "month"
    `,
    db.transfer.findMany({
      where: { householdId, currency: 'EUR', AND: [
        { legs: { some: { date: { lt: start } } } },
        { legs: { some: { date: { gte: selectedStart, lt: end } } } },
      ] },
      select: { memo: true, legs: {
        where: { date: { gte: selectedStart, lt: end } },
        select: { id: true, date: true, amountCents: true, version: true, lockedAt: true, account: { select: { name: true } } },
      } },
    }),
  ]);
  const categoryIds = groups.flatMap(group => group.categories.map(category => category.id));
  const openingBalanceCents = accounts.filter(account => account.createdAt < start)
    .reduce((sum, account) => sum + account.openingBalanceCents, 0)
    + Number(before._sum.amountCents ?? 0);
  const inputs = new Map<string, {
    month: string; incomeCents: number; uncategorizedCents: number; settlementCents: number;
    assignedByCategory: Map<string, number>; activityByCategory: Map<string, number>;
  }>();
  const monthCursor = new Date(start);
  while (monthCursor < end) {
    const key = isoDay(monthCursor).slice(0, 7);
    inputs.set(key, {
      month: key, incomeCents: 0, uncategorizedCents: 0, settlementCents: 0,
      assignedByCategory: new Map(), activityByCategory: new Map(),
    });
    monthCursor.setUTCMonth(monthCursor.getUTCMonth() + 1);
  }
  for (const account of accounts) {
    if (account.createdAt >= start && account.createdAt < end) {
      const month = isoDay(account.createdAt).slice(0, 7);
      const input = inputs.get(month);
      if (input) input.incomeCents += account.openingBalanceCents;
    }
  }
  for (const assignment of assignments) {
    inputs.get(isoDay(assignment.month).slice(0, 7))?.assignedByCategory.set(assignment.categoryId, assignment.amountCents);
  }
  for (const row of historical) {
    const input = inputs.get(isoDay(row.month).slice(0, 7));
    if (!input) continue;
    const amountCents = Number(row.amountCents);
    if (row.kind === 'category' && row.categoryId) input.activityByCategory.set(row.categoryId,
      (input.activityByCategory.get(row.categoryId) ?? 0) + amountCents);
    else if (row.kind === 'income') input.incomeCents += amountCents;
    else input.uncategorizedCents += amountCents;
  }
  for (const settlement of settlementTotals) {
    const monthKey = isoDay(settlement.month).slice(0, 7);
    const input = inputs.get(monthKey);
    if (input) input.settlementCents += Number(settlement.amountCents);
  }
  const calculated = calculateBudget(startMonth, [...inputs.values()], categoryIds, openingBalanceCents);
  const result = calculated[calculated.length - 1];
  const current = result.categories;
  const assignmentVersions = new Map(assignments
    .filter(assignment => assignment.month.getTime() === selectedStart.getTime())
    .map(assignment => [assignment.categoryId, assignment.version]));
  const categoryDetails = new Map<string, { name: string; groupId: string }>();
  const outputGroups = groups.map(group => {
    const categories = group.categories.map(category => {
      const monthValues = current.get(category.id)!;
      categoryDetails.set(category.id, { name: category.name, groupId: group.id });
      return { id: category.id, name: category.name, position: category.position,
        assignmentVersion: assignmentVersions.get(category.id) ?? 0, ...monthValues };
    });
    return {
      id: group.id, name: group.name, position: group.position, categories,
      assignedCents: categories.reduce((sum, item) => sum + item.assignedCents, 0),
      activityCents: categories.reduce((sum, item) => sum + item.activityCents, 0),
      availableCents: categories.reduce((sum, item) => sum + item.availableCents, 0),
    };
  });
  const activity: {
    entryId: string; version: number; date: string; payee: string | null; memo: string | null;
    account: string; locked: boolean; splitId: string | null; amountCents: number; description: string;
    categoryId: string | null; categoryName: string | null; openingSettlement: boolean;
  }[] = [];
  for (const entry of entries.filter(item => isoDay(item.date).slice(0, 7) === month)) {
    const common = {
      entryId: entry.id, version: entry.version, date: isoDay(entry.date),
      payee: entry.payee?.name ?? null, memo: entry.memo, account: entry.account.name,
      locked: entry.lockedAt !== null, openingSettlement: false,
    };
    if (entry.splits.length) {
      for (const split of entry.splits) activity.push({ ...common, splitId: split.id, amountCents: split.amountCents,
        description: split.memo ?? split.payee?.name ?? entry.payee?.name ?? entry.memo ?? 'Split line',
        categoryId: split.category?.id ?? null, categoryName: split.category?.name ?? null });
    } else activity.push({ ...common, splitId: null, amountCents: entry.amountCents,
        description: entry.payee?.name ?? entry.memo ?? 'Entry',
        categoryId: entry.category?.id ?? null, categoryName: entry.category?.name ?? null });
  }
  for (const transfer of openingTransfers) {
    for (const leg of transfer.legs) activity.push({
      entryId: leg.id, version: leg.version, date: isoDay(leg.date), payee: null, memo: transfer.memo,
      account: leg.account.name, locked: leg.lockedAt !== null, splitId: null, amountCents: leg.amountCents,
      description: 'Opening transfer settlement', categoryId: null, categoryName: null, openingSettlement: true,
    });
  }
  activity.sort((a, b) => b.date.localeCompare(a.date));
  return {
    month, startMonth, currentMonth: currentMonth(), canAssign: month <= currentMonth(),
    openingBalanceCents, toAssignCents: result.toAssignCents, assignedCents: result.assignedCents,
    activityCents: result.activityCents, availableCents: result.availableCents,
    uncategorizedCents: result.uncategorizedCents, overspendingCents: result.overspendingCents,
    overspendingByCategory: result.overspendingByCategory.map(item => ({
      ...item, categoryName: categoryDetails.get(item.categoryId)?.name ?? 'Removed category',
    })), groups: outputGroups, activity,
  };
}

async function lockBudget(tx: DB, householdId: number) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(834794, ${householdId}::int)::text`;
}

async function categoryInHousehold(tx: DB, householdId: number, categoryId: string | null) {
  if (!categoryId) return null;
  const category = await tx.budgetCategory.findFirst({ where: { id: categoryId, householdId }, select: { id: true } });
  if (!category) throw new Problem(404, 'category_missing');
  return category.id;
}

export function budgetRoutes(app: FastifyInstance, settings: LedgerSettings) {
  app.get<{ Params: Static<typeof params> }>('/budget/:month', { schema: { params } },
    (request, reply) => read(settings, request, reply, (db, auth) => db.$transaction(
      tx => buildBudget(tx, auth.householdId, request.params.month), { isolationLevel: 'RepeatableRead' },
    )));

  app.post<{ Body: Static<typeof nameBody> }>('/budget/groups', { schema: { body: nameBody } },
    (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      await lockBudget(tx, auth.householdId);
      const name = categoryName(request.body.name);
      if (await tx.budgetCategoryGroup.findFirst({ where: { householdId: auth.householdId, name } })) {
        throw new Problem(409, 'group_exists');
      }
      const position = await tx.budgetCategoryGroup.count({ where: { householdId: auth.householdId } });
      const group = await tx.budgetCategoryGroup.create({ data: { householdId: auth.householdId, name, position } });
      await audit(tx, request.id, auth.memberId, 'budget.group.created', group.id, { name });
      return { status: 201, body: group };
    }));

  app.patch<{ Params: Static<typeof groupParams>; Body: Static<typeof nameBody> }>('/budget/groups/:id',
    { schema: { params: groupParams, body: nameBody } }, (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      await lockBudget(tx, auth.householdId);
      const current = await tx.budgetCategoryGroup.findFirst({ where: { id: request.params.id, householdId: auth.householdId } });
      if (!current) throw new Problem(404, 'group_missing');
      const name = categoryName(request.body.name);
      if (name !== current.name && await tx.budgetCategoryGroup.findFirst({ where: { householdId: auth.householdId, name } })) {
        throw new Problem(409, 'group_exists');
      }
      const group = await tx.budgetCategoryGroup.update({ where: { id: current.id }, data: { name } });
      await audit(tx, request.id, auth.memberId, 'budget.group.updated', group.id, { before: current.name, after: name });
      return { status: 200, body: group };
    }));

  app.post<{ Body: Static<typeof categoryBody> }>('/budget/categories', { schema: { body: categoryBody } },
    (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      await lockBudget(tx, auth.householdId);
      const group = await tx.budgetCategoryGroup.findFirst({ where: { id: request.body.groupId, householdId: auth.householdId } });
      if (!group) throw new Problem(404, 'group_missing');
      const name = categoryName(request.body.name);
      if (await tx.budgetCategory.findFirst({ where: { groupId: group.id, name } })) throw new Problem(409, 'category_exists');
      const position = await tx.budgetCategory.count({ where: { groupId: group.id } });
      const category = await tx.budgetCategory.create({ data: { householdId: auth.householdId, groupId: group.id, name, position } });
      await audit(tx, request.id, auth.memberId, 'budget.category.created', category.id, { groupId: group.id, name });
      return { status: 201, body: category };
    }));

  app.patch<{ Params: Static<typeof categoryParams>; Body: Static<typeof nameBody> }>('/budget/categories/:id',
    { schema: { params: categoryParams, body: nameBody } }, (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      await lockBudget(tx, auth.householdId);
      const current = await tx.budgetCategory.findFirst({ where: { id: request.params.id, householdId: auth.householdId } });
      if (!current) throw new Problem(404, 'category_missing');
      const name = categoryName(request.body.name);
      if (name !== current.name && await tx.budgetCategory.findFirst({ where: { groupId: current.groupId, name } })) {
        throw new Problem(409, 'category_exists');
      }
      const category = await tx.budgetCategory.update({ where: { id: current.id }, data: { name } });
      await audit(tx, request.id, auth.memberId, 'budget.category.updated', category.id, { before: current.name, after: name });
      return { status: 200, body: category };
    }));

  app.patch<{ Params: Static<typeof assignmentParams>; Body: Static<typeof assignmentBody> }>('/budget/assignments/:categoryId/:month',
    { schema: { params: assignmentParams, body: assignmentBody } }, (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      await lockBudget(tx, auth.householdId);
      const month = monthDate(request.params.month);
      const budget = await tx.budget.findFirst({ where: { householdId: auth.householdId } });
      if (!budget) throw new Problem(503, 'budget_unavailable');
      if (request.params.month < isoDay(budget.startMonth).slice(0, 7)) throw new Problem(400, 'before_budget_start');
      if (request.params.month > currentMonth()) throw new Problem(409, 'future_month');
      const category = await tx.budgetCategory.findFirst({ where: { id: request.params.categoryId, householdId: auth.householdId } });
      if (!category) throw new Problem(404, 'category_missing');
      const where = { categoryId_month: { categoryId: category.id, month } };
      const current = await tx.budgetAssignment.findUnique({ where });
      if ((current?.version ?? 0) !== request.body.version) throw new Problem(409, 'stale_record', { version: current?.version ?? 0 });
      const assignment = current
        ? await tx.budgetAssignment.update({ where, data: { amountCents: request.body.amountCents, version: { increment: 1 }, updatedBy: auth.memberId } })
        : await tx.budgetAssignment.create({ data: { categoryId: category.id, month, amountCents: request.body.amountCents, updatedBy: auth.memberId } });
      await audit(tx, request.id, auth.memberId, 'budget.assignment.updated', `${category.id}:${request.params.month}`, {
        before: current?.amountCents ?? 0, after: assignment.amountCents, month: request.params.month,
      });
      return { status: 200, body: { ...assignment, month: isoDay(assignment.month) } };
    }));

  app.patch<{ Params: Static<typeof transactionParams>; Body: Static<typeof categorizeBody> }>('/transactions/:id/categories',
    { schema: { params: transactionParams, body: categorizeBody } }, (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
      const located = await tx.transaction.findFirst({ where: { id: request.params.id, householdId: auth.householdId }, select: { accountId: true } });
      if (!located) throw new Problem(404, 'entry_missing');
      await lockAccount(tx, auth.householdId, located.accountId);
      const current = await tx.transaction.findFirst({ where: { id: request.params.id, householdId: auth.householdId }, include: entryInclude });
      if (!current) throw new Problem(404, 'entry_missing');
      if (current.transferId) throw new Problem(409, 'transfer_entry');
      if (current.version !== request.body.version) throw new Problem(409, 'stale_record', { version: current.version });
      const body = request.body;
      const before = current.splits.length ? current.splits.map(split => ({ id: split.id, categoryId: split.category?.id ?? null }))
        : { categoryId: current.categoryId };
      if ('splits' in body) {
        if (current.splits.length !== body.splits.length
          || current.splits.some(split => !body.splits.some(change => change.id === split.id))) {
          throw new Problem(409, 'stale_record', { version: current.version });
        }
        for (const change of body.splits) {
          await categoryInHousehold(tx, auth.householdId, change.categoryId);
          await tx.transactionSplit.update({ where: { id: change.id }, data: { categoryId: change.categoryId } });
        }
      } else {
        if (current.splits.length) throw new Problem(400, 'split_categories_required');
        await categoryInHousehold(tx, auth.householdId, body.categoryId);
        await tx.transaction.update({ where: { id: current.id }, data: { categoryId: body.categoryId } });
      }
      const entry = await tx.transaction.update({ where: { id: current.id }, data: { version: { increment: 1 } }, include: entryInclude });
      const after = entry.splits.length ? entry.splits.map(split => ({ id: split.id, categoryId: split.category?.id ?? null }))
        : { categoryId: entry.categoryId };
      await record(tx, request.id, auth.memberId, 'budget.transaction.categorized', entry.id, { before, after });
      return { status: 200, body: entryView(entry) };
    }));
}
