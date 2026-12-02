import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateBudget } from '../src/budget/math.js';

test('budget math carries positive envelopes and charges each overspend once in the next month', () => {
  const first = calculateBudget('2026-12', [
    { month: '2026-12', incomeCents: 12_000, uncategorizedCents: -2_000, settlementCents: 0,
      assignedByCategory: new Map([['food', 5_000], ['travel', 2_000]]),
      activityByCategory: new Map([['food', -1_000], ['travel', 200]]) },
    { month: '2027-01', incomeCents: 0, uncategorizedCents: -1_000, settlementCents: 500,
      assignedByCategory: new Map([['food', 500], ['travel', 200]]),
      activityByCategory: new Map([['food', -5_000], ['travel', 100]]) },
    { month: '2027-02', incomeCents: 3_000, uncategorizedCents: 0, settlementCents: -500,
      assignedByCategory: new Map(), activityByCategory: new Map([['food', 100]]) },
    { month: '2027-03', incomeCents: 0, uncategorizedCents: 0, settlementCents: 0,
      assignedByCategory: new Map(), activityByCategory: new Map() },
  ], ['food', 'travel'], 10_000);

  assert.equal(first[0].toAssignCents, 13_000);
  assert.equal(first[0].categories.get('food')?.availableCents, 4_000);
  assert.equal(first[0].categories.get('travel')?.availableCents, 2_200);
  assert.equal(first[1].toAssignCents, 11_800);
  assert.equal(first[1].categories.get('food')?.availableCents, -500);
  assert.equal(first[2].toAssignCents, 13_800);
  assert.deepEqual(first[2].overspendingByCategory, [{ categoryId: 'food', amountCents: 500 }]);
  assert.equal(first[2].categories.get('food')?.availableCents, 100);
  assert.equal(first[3].toAssignCents, 13_800);
  assert.equal(first[3].overspendingCents, 0);

  const afterHistoricalEdit = calculateBudget('2026-12', [
    { month: '2026-12', incomeCents: 12_000, uncategorizedCents: -2_000, settlementCents: 0,
      assignedByCategory: new Map([['food', 5_000], ['travel', 2_000]]),
      activityByCategory: new Map([['food', -1_000], ['travel', 200]]) },
    { month: '2027-01', incomeCents: 0, uncategorizedCents: -1_000, settlementCents: 0,
      assignedByCategory: new Map([['food', 500], ['travel', 200]]),
      activityByCategory: new Map([['food', -4_000], ['travel', 100]]) },
    { month: '2027-02', incomeCents: 3_000, uncategorizedCents: 0, settlementCents: 0,
      assignedByCategory: new Map(), activityByCategory: new Map([['food', 100]]) },
  ], ['food', 'travel'], 10_000);
  assert.equal(afterHistoricalEdit[2].overspendingCents, 0);
  assert.equal(afterHistoricalEdit[2].toAssignCents, 14_300);
});

test('the first calculated month must match the budget start', () => {
  assert.throws(() => calculateBudget('2026-12', [{ month: '2027-01', incomeCents: 0,
    uncategorizedCents: 0, settlementCents: 0, assignedByCategory: new Map(), activityByCategory: new Map() }], [], 0));
});
