export type BudgetMonthInput = {
  month: string;
  incomeCents: number;
  uncategorizedCents: number;
  settlementCents: number;
  assignedByCategory: Map<string, number>;
  activityByCategory: Map<string, number>;
};

export type BudgetCategoryMonth = {
  assignedCents: number;
  activityCents: number;
  availableCents: number;
};

export type BudgetMonth = {
  month: string;
  toAssignCents: number;
  assignedCents: number;
  activityCents: number;
  availableCents: number;
  uncategorizedCents: number;
  overspendingCents: number;
  overspendingByCategory: { categoryId: string; amountCents: number }[];
  categories: Map<string, BudgetCategoryMonth>;
};

export function calculateBudget(startMonth: string, months: BudgetMonthInput[], categoryIds: string[],
  openingBalanceCents: number) {
  let toAssignCents = openingBalanceCents;
  let previousAvailable = new Map(categoryIds.map(id => [id, 0]));
  const result: BudgetMonth[] = [];

  for (const month of months) {
    const overspendingByCategory = categoryIds.flatMap(categoryId => {
      const balance = previousAvailable.get(categoryId) ?? 0;
      return balance < 0 ? [{ categoryId, amountCents: -balance }] : [];
    });
    const overspendingCents = overspendingByCategory.reduce((sum, item) => sum + item.amountCents, 0);
    const categories = new Map<string, BudgetCategoryMonth>();
    let assignedCents = 0;
    let activityCents = 0;
    let availableCents = 0;

    for (const categoryId of categoryIds) {
      const assigned = month.assignedByCategory.get(categoryId) ?? 0;
      const activity = month.activityByCategory.get(categoryId) ?? 0;
      const available = Math.max(0, previousAvailable.get(categoryId) ?? 0) + assigned + activity;
      categories.set(categoryId, { assignedCents: assigned, activityCents: activity, availableCents: available });
      assignedCents += assigned;
      activityCents += activity;
      availableCents += available;
    }

    toAssignCents += month.incomeCents + month.uncategorizedCents + month.settlementCents
      - assignedCents - overspendingCents;
    result.push({
      month: month.month, toAssignCents, assignedCents, activityCents, availableCents,
      uncategorizedCents: month.uncategorizedCents, overspendingCents, overspendingByCategory, categories,
    });
    previousAvailable = new Map([...categories].map(([id, value]) => [id, value.availableCents]));
  }

  if (months[0]?.month !== startMonth) throw new Error('Budget calculation must begin at its configured start month');
  return result;
}
