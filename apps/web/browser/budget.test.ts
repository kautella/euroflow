import { expect, test } from '@playwright/test';
import { signIn } from './session';

const admin = process.env.EUROFLOW_BROWSER_ADMIN ?? 'ComposeBrowser@example.test';

const cents = (text: string): number => Math.round(
  Number(text.replace(/[^0-9,.-]/g, '').replaceAll(',', '')) * 100,
);

test('administrator creates envelopes, assigns money and categorizes linked ledger activity', async ({ context, page, request }) => {
  await signIn(page, request, admin, '/#/budget');
  await expect(page.getByRole('heading', { name: 'Monthly envelopes' })).toBeVisible();
  const stamp = Date.now().toString(36);
  const groupName = `Browser group ${stamp}`;
  const categoryName = `Browser food ${stamp}`;
  const accountName = `Browser budget ${stamp}`;
  const entryMemo = `Budget expense ${stamp}`;

  await page.getByRole('textbox', { name: 'New group' }).fill(groupName);
  await page.getByRole('button', { name: 'Add group' }).click();
  await expect(page.getByText('Category group created.')).toBeVisible();
  await page.getByRole('combobox', { name: 'Group' }).selectOption({ label: groupName });
  await page.getByRole('textbox', { name: 'New category' }).fill(categoryName);
  await page.getByRole('button', { name: 'Add category' }).click();
  await expect(page.getByText('Category created.')).toBeVisible();

  const monthDate = new Date();
  const month = `${monthDate.getUTCFullYear()}-${String(monthDate.getUTCMonth() + 1).padStart(2, '0')}`;
  const budgetTable = page.getByRole('region', { name: `${month} category budget` });
  const categoryRow = budgetTable.getByRole('row').filter({ hasText: categoryName });
  const draftInput = categoryRow.getByRole('textbox', { name: `Assigned to ${categoryName}` });
  await expect(draftInput).toBeVisible();
  await draftInput.fill('5.00');
  const otherTab = await context.newPage();
  await otherTab.goto('/#/budget');
  const otherRow = otherTab.getByRole('region', { name: `${month} category budget` })
    .getByRole('row').filter({ hasText: categoryName });
  await otherRow.getByRole('textbox', { name: `Assigned to ${categoryName}` }).fill('7.00');
  await otherRow.getByRole('button', { name: 'Save' }).click();
  await expect(otherTab.getByText('Monthly assignment saved.')).toBeVisible();
  await expect(categoryRow.getByText('Changed elsewhere.')).toBeVisible({ timeout: 8_000 });
  await expect(categoryRow.getByRole('button', { name: 'Save' })).toBeDisabled();
  await categoryRow.getByRole('button', { name: 'Reload latest' }).click();
  await expect(draftInput).toHaveValue('7.00');
  await expect(categoryRow.getByText('Changed elsewhere.')).not.toBeVisible();
  await otherTab.close();

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Accounts' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill(accountName);
  await page.getByRole('combobox', { name: 'Type' }).selectOption('CHECKING');
  await page.getByRole('textbox', { name: 'Opening balance' }).fill('100.00');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Account created.')).toBeVisible();
  await page.getByRole('row').filter({ hasText: accountName })
    .getByRole('link', { name: 'Open register' }).click();
  await page.locator('#entry-amount').fill('25.00');
  await page.locator('#entry-memo').fill(entryMemo);
  await page.getByRole('button', { name: 'Add entry' }).click();
  await expect(page.getByText('Entry added.')).toBeVisible();

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Budget' }).click();
  const activity = page.getByRole('region', { name: `${month} transaction activity` });
  const entryRow = activity.getByRole('row').filter({ hasText: entryMemo });
  await expect(entryRow).toBeVisible();
  const assignmentInput = categoryRow.getByRole('textbox', { name: `Assigned to ${categoryName}` });
  const previousAssignmentCents = cents(await assignmentInput.inputValue());
  const toAssign = page.locator(`section[aria-label="${month} budget totals"] .budget-summary`)
    .filter({ hasText: 'To assign' }).locator('strong');
  const beforeAssignment = cents(await toAssign.innerText());
  await categoryRow.getByRole('textbox', { name: `Assigned to ${categoryName}` }).fill('30.00');
  await categoryRow.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Monthly assignment saved.')).toBeVisible();
  const expectedAfterAssignment = beforeAssignment - (3000 - previousAssignmentCents);
  await expect.poll(async () => cents(await toAssign.innerText())).toBe(expectedAfterAssignment);
  await expect(categoryRow.getByText('€30.00', { exact: true })).toBeVisible();

  await entryRow.getByRole('combobox', { name: `Category for ${entryMemo}` }).selectOption({ label: categoryName });
  await expect(page.getByText('Transaction category updated.')).toBeVisible();
  await expect.poll(async () => cents(await toAssign.innerText())).toBe(expectedAfterAssignment + 2500);
  await expect(categoryRow.getByText('€5.00', { exact: true })).toBeVisible();
});
