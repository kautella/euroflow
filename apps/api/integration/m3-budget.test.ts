import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaPg } from '@prisma/adapter-pg';
import { buildApp } from '../src/app.js';
import { deriveKey, fingerprint } from '../src/access/keys.js';
import { PrismaClient } from '../src/generated/prisma/client.js';

const origin = 'https://euroflow.example.test';
const key = randomBytes(32);
function database(variable: string) {
  const connectionString = process.env[variable];
  if (!connectionString || new URL(connectionString).pathname !== '/euroflow_access_test') {
    throw new Error(`${variable} must target a disposable euroflow_access_test database`);
  }
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}
const newKey = () => randomUUID();

test('budget derives shared household envelopes and safely recategorizes reconciled activity', { timeout: 90_000 }, async t => {
  const adminDb = database('TEST_DB_ADMIN');
  const db = database('TEST_DB_RUNTIME');
  const app = buildApp(async () => { await db.$queryRaw`SELECT 1`; }, {
    db, origin, codeKey: deriveKey(key, 'email-codes'), mailFailure: () => assert.fail('Unexpected mail failure'),
  });
  t.after(async () => { await app.close(); await Promise.all([db.$disconnect(), adminDb.$disconnect()]); });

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
  await adminDb.household.upsert({
    where: { id: 1 }, create: { id: 1, name: 'Budget household' }, update: { name: 'Budget household' },
  });
  const startMonthDate = startOfPreviousMonth(new Date());
  await adminDb.budget.upsert({
    where: { id: 1 }, create: { id: 1, householdId: 1, startMonth: startMonthDate },
    update: { householdId: 1, startMonth: startMonthDate },
  });
  const admin = await adminDb.member.upsert({
    where: { email: 'budget-admin@example.test' },
    create: { email: 'budget-admin@example.test', role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1 },
    update: { role: 'ADMIN', enabled: true, emailVerified: true, householdId: 1 },
  });
  const member = await adminDb.member.upsert({
    where: { email: 'budget-member@example.test' },
    create: { email: 'budget-member@example.test', role: 'MEMBER', enabled: true, emailVerified: true, householdId: 1 },
    update: { role: 'MEMBER', enabled: true, emailVerified: true, householdId: 1 },
  });
  async function sessionFor(memberId: string) {
    const token = randomBytes(32).toString('hex');
    const session = await adminDb.loginSession.create({
      data: { memberId, fingerprint: fingerprint(token), expiresAt: new Date(Date.now() + 3_600_000) },
    });
    return { cookie: `__Host-euroflow=${token}`, id: session.id };
  }
  const adminAuth = await sessionFor(admin.id);
  const memberAuth = await sessionFor(member.id);
  function get(path: string, auth = adminAuth) {
    return app.inject({ url: `/api${path}`, headers: { cookie: auth.cookie } });
  }
  function write(method: 'POST' | 'PATCH', path: string, body: object, auth = adminAuth) {
    return app.inject({ method, url: `/api${path}`, payload: body, headers: {
      origin, cookie: auth.cookie, 'x-euroflow-session': auth.id,
      'content-type': 'application/json', 'x-idempotency-key': newKey(),
    } });
  }
  const currentMonth = new Date().toISOString().slice(0, 7);
  const day = new Date().toISOString().slice(0, 10);
  const nextMonthDate = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1));
  const nextMonth = nextMonthDate.toISOString().slice(0, 7);
  const afterNextMonth = new Date(Date.UTC(nextMonthDate.getUTCFullYear(), nextMonthDate.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
  const pastMonth = startOfPreviousMonth(new Date()).toISOString().slice(0, 7);

  const accountResponse = await write('POST', '/accounts', {
    name: 'Budget checking', type: 'CHECKING', currency: 'EUR', openingBalanceCents: 10_000,
  });
  assert.equal(accountResponse.statusCode, 201, accountResponse.body);
  const account = accountResponse.json();
  await adminDb.account.update({
    where: { id: account.id }, data: { createdAt: new Date(startMonthDate.getTime() - 86_400_000) },
  });
  const savingsResponse = await write('POST', '/accounts', {
    name: 'Budget savings', type: 'SAVINGS', currency: 'EUR', openingBalanceCents: 5_000,
  });
  assert.equal(savingsResponse.statusCode, 201, savingsResponse.body);
  const savings = savingsResponse.json();

  const groupResponse = await write('POST', '/budget/groups', { name: 'Everyday' });
  assert.equal(groupResponse.statusCode, 201, groupResponse.body);
  const group = groupResponse.json();
  const foodResponse = await write('POST', '/budget/categories', { groupId: group.id, name: 'Food' });
  const travelResponse = await write('POST', '/budget/categories', { groupId: group.id, name: 'Travel' });
  assert.equal(foodResponse.statusCode, 201, foodResponse.body);
  assert.equal(travelResponse.statusCode, 201, travelResponse.body);
  const food = foodResponse.json();
  const travel = travelResponse.json();

  const income = await write('POST', '/transactions', {
    accountId: account.id, date: day, amountCents: 12_000, cleared: true, memo: 'Pay',
  });
  const expense = await write('POST', '/transactions', {
    accountId: account.id, date: day, amountCents: -2_000, cleared: true, memo: 'Groceries',
  });
  const splitEntryResponse = await write('POST', '/transactions', {
    accountId: account.id, date: day, amountCents: -1_000, cleared: true, memo: 'Mixed receipt',
    splits: [
      { amountCents: -1_500, memo: 'Food portion' },
      { amountCents: 500, memo: 'Store refund' },
    ],
  });
  assert.equal(income.statusCode, 201, income.body);
  assert.equal(expense.statusCode, 201, expense.body);
  assert.equal(splitEntryResponse.statusCode, 201, splitEntryResponse.body);
  const uncategorized = await get(`/budget/${currentMonth}`);
  assert.equal(uncategorized.statusCode, 200, uncategorized.body);
  assert.equal(uncategorized.json().openingBalanceCents, 10_000);
  assert.equal(uncategorized.json().toAssignCents, 24_000);
  assert.equal(uncategorized.json().uncategorizedCents, -3_500);
  assert.equal(uncategorized.json().activity.length, 4);

  const reconcile = await write('POST', '/reconciliations', {
    accountId: account.id, statementDate: day, statementBalanceCents: 19_000,
  });
  assert.equal(reconcile.statusCode, 201, reconcile.body);
  const lockedExpense = await get(`/accounts/${account.id}`);
  const lockedEntry = lockedExpense.json().entries.find((entry: { memo: string }) => entry.memo === 'Groceries');
  assert.equal(lockedEntry.locked, true);
  const categorizedLocked = await write('PATCH', `/transactions/${lockedEntry.id}/categories`, {
    version: lockedEntry.version, categoryId: food.id,
  });
  assert.equal(categorizedLocked.statusCode, 200, categorizedLocked.body);
  assert.equal(categorizedLocked.json().locked, true);
  assert.equal(categorizedLocked.json().amountCents, -2_000);
  assert.equal(categorizedLocked.json().date, day);

  const splitEntry = (await get(`/accounts/${account.id}`)).json().entries
    .find((entry: { memo: string }) => entry.memo === 'Mixed receipt');
  const categorizedSplit = await write('PATCH', `/transactions/${splitEntry.id}/categories`, {
    version: splitEntry.version,
    splits: [
      { id: splitEntry.splits.find((line: { memo: string }) => line.memo === 'Food portion').id, categoryId: food.id },
      { id: splitEntry.splits.find((line: { memo: string }) => line.memo === 'Store refund').id, categoryId: travel.id },
    ],
  });
  assert.equal(categorizedSplit.statusCode, 200, categorizedSplit.body);
  assert.equal(categorizedSplit.json().locked, true);
  assert.equal(categorizedSplit.json().amountCents, -1_000);

  const pastFood = await write('PATCH', `/budget/assignments/${food.id}/${pastMonth}`, {
    version: 0, amountCents: 0,
  });
  assert.equal(pastFood.statusCode, 200, pastFood.body);
  const currentFood = (await get(`/budget/${currentMonth}`)).json().groups[0].categories
    .find((category: { id: string }) => category.id === food.id);
  const assignmentFood = await write('PATCH', `/budget/assignments/${food.id}/${currentMonth}`, {
    version: currentFood.assignmentVersion, amountCents: 5_000,
  });
  const assignmentTravel = await write('PATCH', `/budget/assignments/${travel.id}/${currentMonth}`, {
    version: 0, amountCents: 2_000,
  });
  assert.equal(assignmentFood.statusCode, 200, assignmentFood.body);
  assert.equal(assignmentTravel.statusCode, 200, assignmentTravel.body);
  const recategorized = await write('PATCH', `/transactions/${lockedEntry.id}/categories`, {
    version: categorizedLocked.json().version, categoryId: travel.id,
  });
  assert.equal(recategorized.statusCode, 200, recategorized.body);
  const budget = await get(`/budget/${currentMonth}`);
  assert.equal(budget.json().toAssignCents, 20_000);
  assert.equal(budget.json().uncategorizedCents, 0);
  const categories = budget.json().groups[0].categories;
  assert.equal(categories.find((category: { id: string }) => category.id === food.id).availableCents, 3_500);
  assert.equal(categories.find((category: { id: string }) => category.id === travel.id).availableCents, 500);
  assert.equal(budget.json().activity.find((line: { entryId: string }) => line.entryId === lockedEntry.id).categoryId, travel.id);

  const overspend = await write('POST', '/transactions', {
    accountId: account.id, date: day, amountCents: -6_000, categoryId: food.id, memo: 'Large shop',
  });
  assert.equal(overspend.statusCode, 201, overspend.body);
  const thisMonth = await get(`/budget/${currentMonth}`);
  assert.equal(thisMonth.json().groups[0].categories.find((category: { id: string }) => category.id === food.id).availableCents, -2_500);
  const future = await get(`/budget/${nextMonth}`);
  assert.equal(future.statusCode, 200, future.body);
  assert.equal(future.json().toAssignCents, 17_500);
  assert.deepEqual(future.json().overspendingByCategory.map((row: { categoryName: string }) => row.categoryName), ['Food']);
  assert.equal(future.json().groups[0].categories.find((category: { id: string }) => category.id === food.id).availableCents, 0);
  assert.equal((await get(`/budget/${afterNextMonth}`)).json().toAssignCents, 17_500);

  const pastAssignment = await write('PATCH', `/budget/assignments/${travel.id}/${pastMonth}`, {
    version: 0, amountCents: 1_000,
  });
  assert.equal(pastAssignment.statusCode, 200, pastAssignment.body);
  const afterHistoricalEdit = await get(`/budget/${currentMonth}`);
  assert.equal(afterHistoricalEdit.json().toAssignCents, 19_000);
  assert.equal(afterHistoricalEdit.json().groups[0].categories.find((category: { id: string }) => category.id === travel.id).availableCents, 1_500);
  assert.equal((await get(`/budget/${nextMonth}`)).json().toAssignCents, 16_500);

  const transfer = await write('POST', '/transfers', {
    fromAccountId: account.id, toAccountId: savings.id, date: day, amountCents: 3_000,
  });
  assert.equal(transfer.statusCode, 201, transfer.body);
  assert.equal((await get(`/budget/${currentMonth}`)).json().toAssignCents, 19_000);
  assert.equal((await get(`/budget/${nextMonth}`)).json().toAssignCents, 16_500);

  const futureAssignment = await write('PATCH', `/budget/assignments/${food.id}/${nextMonth}`, { version: 0, amountCents: 1_000 });
  assert.equal(futureAssignment.statusCode, 409);
  assert.equal(futureAssignment.json().error, 'future_month');
  assert.equal((await write('POST', '/budget/groups', { name: 'Forbidden' }, memberAuth)).statusCode, 403);
  assert.equal((await get(`/budget/${currentMonth}`, memberAuth)).statusCode, 200);
  const audits = await adminDb.auditEntry.findMany({ where: { event: { in: ['budget.assignment.updated', 'budget.transaction.categorized'] } } });
  assert.ok(audits.some(entry => (entry.details as { before?: number } | null)?.before === 0));
  assert.ok(audits.some(entry => entry.event === 'budget.transaction.categorized'));

  const openingBaseline = (await get(`/budget/${pastMonth}`)).json();
  const currentBaseline = (await get(`/budget/${currentMonth}`)).json();
  const nextBaseline = (await get(`/budget/${nextMonth}`)).json();
  const dayBeforeStart = new Date(startMonthDate.getTime() - 86_400_000).toISOString().slice(0, 10);
  const startDay = startMonthDate.toISOString().slice(0, 10);
  const beforeOnly = await write('POST', '/transfers', {
    fromAccountId: account.id, toAccountId: savings.id, date: dayBeforeStart,
    fromDate: dayBeforeStart, toDate: dayBeforeStart, amountCents: 500,
  });
  assert.equal(beforeOnly.statusCode, 201, beforeOnly.body);
  assert.equal((await get(`/budget/${pastMonth}`)).json().openingBalanceCents, openingBaseline.openingBalanceCents);
  assert.equal((await get(`/budget/${currentMonth}`)).json().toAssignCents, currentBaseline.toAssignCents);

  const debitBeforeCreditAtStart = await write('POST', '/transfers', {
    fromAccountId: account.id, toAccountId: savings.id, date: startDay,
    fromDate: dayBeforeStart, toDate: startDay, amountCents: 1_000,
  });
  const creditBeforeDebitInCurrent = await write('POST', '/transfers', {
    fromAccountId: account.id, toAccountId: savings.id, date: startDay,
    fromDate: `${currentMonth}-01`, toDate: dayBeforeStart, amountCents: 2_000,
  });
  assert.equal(debitBeforeCreditAtStart.statusCode, 201, debitBeforeCreditAtStart.body);
  assert.equal(creditBeforeDebitInCurrent.statusCode, 201, creditBeforeDebitInCurrent.body);
  const afterCutoffTransfers = await get(`/budget/${pastMonth}`);
  assert.equal(afterCutoffTransfers.json().openingBalanceCents, openingBaseline.openingBalanceCents + 1_000);
  assert.equal(afterCutoffTransfers.json().toAssignCents, openingBaseline.toAssignCents + 2_000);
  assert.equal(afterCutoffTransfers.json().activityCents, openingBaseline.activityCents);
  assert.equal(afterCutoffTransfers.json().availableCents, openingBaseline.availableCents);
  assert.deepEqual(afterCutoffTransfers.json().activity.filter((line: { openingSettlement: boolean }) => line.openingSettlement)
    .map((line: { amountCents: number }) => line.amountCents), [1_000]);
  const afterCurrentSettlement = await get(`/budget/${currentMonth}`);
  assert.equal(afterCurrentSettlement.json().toAssignCents, currentBaseline.toAssignCents);
  assert.equal(afterCurrentSettlement.json().activityCents, currentBaseline.activityCents);
  assert.equal(afterCurrentSettlement.json().availableCents, currentBaseline.availableCents);
  assert.deepEqual(afterCurrentSettlement.json().activity.filter((line: { openingSettlement: boolean }) => line.openingSettlement)
    .map((line: { amountCents: number }) => line.amountCents), [-2_000]);
  assert.equal((await get(`/budget/${nextMonth}`)).json().toAssignCents, nextBaseline.toAssignCents);

  const categorizedThenSplit = await write('POST', '/transactions', {
    accountId: account.id, date: day, amountCents: -100, categoryId: food.id, memo: 'Split conversion',
  });
  assert.equal(categorizedThenSplit.statusCode, 201, categorizedThenSplit.body);
  const conflictingCreate = await write('POST', '/transactions', {
    accountId: account.id, date: day, amountCents: -200, categoryId: food.id,
    splits: [{ amountCents: -200 }],
  });
  assert.equal(conflictingCreate.statusCode, 400);
  assert.equal(conflictingCreate.json().error, 'category_split_conflict');
  const conflictingEdit = await write('PATCH', `/transactions/${categorizedThenSplit.json().id}`, {
    version: categorizedThenSplit.json().version, categoryId: food.id, splits: [{ amountCents: -100 }],
  });
  assert.equal(conflictingEdit.statusCode, 400);
  assert.equal(conflictingEdit.json().error, 'category_split_conflict');
  const convertedToSplit = await write('PATCH', `/transactions/${categorizedThenSplit.json().id}`, {
    version: categorizedThenSplit.json().version, splits: [{ amountCents: -100 }],
  });
  assert.equal(convertedToSplit.statusCode, 200, convertedToSplit.body);
  assert.equal(convertedToSplit.json().category, null);
  assert.equal(convertedToSplit.json().splits[0].category, null);
  const convertedToUnsplit = await write('PATCH', `/transactions/${categorizedThenSplit.json().id}`, {
    version: convertedToSplit.json().version, splits: null,
  });
  assert.equal(convertedToUnsplit.statusCode, 200, convertedToUnsplit.body);
  assert.equal(convertedToUnsplit.json().category, null);
  const explicitlyCategorized = await write('PATCH', `/transactions/${categorizedThenSplit.json().id}`, {
    version: convertedToUnsplit.json().version, categoryId: travel.id,
  });
  assert.equal(explicitlyCategorized.statusCode, 200, explicitlyCategorized.body);
  assert.equal(explicitlyCategorized.json().category.id, travel.id);
});

function startOfPreviousMonth(value: Date) {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() - 1, 1));
}
