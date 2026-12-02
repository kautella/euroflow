import { expect, test } from '@playwright/test';
import { signIn } from './session';

const admin = process.env.EUROFLOW_BROWSER_ADMIN ?? 'ComposeBrowser@example.test';

test('an administrator records entries, pairs a transfer and locks a statement', async ({ page, request }) => {
  await signIn(page, request, admin, '/#/accounts');
  await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeVisible();

  const stamp = Date.now().toString(36);
  const checkingName = `Browser checking ${stamp}`;
  const savingsName = `Browser savings ${stamp}`;

  await page.getByRole('textbox', { name: 'Name' }).fill(checkingName);
  await page.getByRole('combobox', { name: 'Type' }).selectOption('CHECKING');
  await expect(page.getByRole('textbox', { name: 'ISO currency' })).toHaveValue('EUR');
  await page.getByRole('textbox', { name: 'Opening balance' }).fill('100.00');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Account created.')).toBeVisible();
  await page.getByRole('row').filter({ hasText: checkingName })
    .getByRole('link', { name: 'Open register' }).click();
  await expect(page.getByRole('heading', { name: checkingName })).toBeVisible();

  await page.locator('#entry-amount').fill('25.00');
  await page.locator('#entry-memo').fill('Browser coffee');
  await page.locator('#entry-form').getByRole('checkbox', { name: 'Cleared' }).check();
  await page.getByRole('button', { name: 'Add entry' }).click();
  await expect(page.getByText('Entry added.')).toBeVisible();
  const register = page.getByRole('region', { name: `Register for ${checkingName}` });
  await expect(register.getByText('Browser coffee')).toBeVisible();
  await expect(register.getByText('-€25.00')).toBeVisible();
  await expect(page.getByText('€75.00').first()).toBeVisible();

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Accounts' }).click();
  await page.getByRole('textbox', { name: 'Name' }).fill(savingsName);
  await page.getByRole('combobox', { name: 'Type' }).selectOption('SAVINGS');
  await expect(page.getByRole('textbox', { name: 'ISO currency' })).toHaveValue('EUR');
  await page.getByRole('textbox', { name: 'Opening balance' }).fill('0.00');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Account created.')).toBeVisible();
  await page.getByRole('row').filter({ hasText: checkingName })
    .getByRole('link', { name: 'Open register' }).click();
  await expect(page.getByRole('heading', { name: checkingName })).toBeVisible();

  await page.locator('#statement-balance').fill('66.00');
  await page.locator('#transfer-account').selectOption({ label: savingsName });
  await page.locator('#transfer-amount').fill('10.00');
  await page.locator('#transfer-form').getByRole('checkbox', { name: 'Cleared in sending account' }).check();
  await page.getByRole('button', { name: 'Create transfer' }).click();
  await expect(page.getByText('Transfer created.')).toBeVisible();
  await expect(page.getByText('€65.00').first()).toBeVisible();
  await expect(register.getByText(`Transfer · ${savingsName}`)).toBeVisible();

  await expect(page.locator('#statement-balance')).toHaveValue('66.00');
  await page.locator('#statement-balance').fill('65.00');
  await page.getByRole('button', { name: 'Reconcile' }).click();
  await expect(page.getByText('Reconciliation locked the cleared entries through the statement date.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Reconciliations' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Edit transfer', exact: true }).click();
  await expect(page.locator('#transfer-edit-amount')).toBeDisabled();
  await expect(page.getByLabel('Sending posting date', { exact: true })).toBeDisabled();
  await expect(page.getByLabel('Receiving posting date', { exact: true })).toBeEditable();
  await expect(page.getByRole('checkbox', { name: 'Cleared in sending account' })).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: 'Cleared in receiving account' })).not.toBeChecked();
  await page.getByRole('checkbox', { name: 'Cleared in receiving account' }).check();
  await page.getByRole('button', { name: 'Save transfer' }).click();
  await expect(page.getByText('Transfer updated.')).toBeVisible();
});

test('a committed write can be retried after reloading the same tab', async ({ page, request }) => {
  await signIn(page, request, admin, '/#/accounts');
  const stamp = Date.now().toString(36);
  const accountName = `Browser retry ${stamp}`;
  const entryMemo = `Uncertain entry ${stamp}`;

  await page.getByRole('textbox', { name: 'Name' }).fill(accountName);
  await page.getByRole('combobox', { name: 'Type' }).selectOption('CHECKING');
  await expect(page.getByRole('textbox', { name: 'ISO currency' })).toHaveValue('EUR');
  await page.getByRole('textbox', { name: 'Opening balance' }).fill('0.00');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Account created.')).toBeVisible();
  await page.getByRole('row').filter({ hasText: accountName })
    .getByRole('link', { name: 'Open register' }).click();
  await expect(page.getByRole('heading', { name: accountName })).toBeVisible();

  let requests = 0;
  let loseFirstResponse = true;
  await page.route('**/api/transactions', async route => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    requests++;
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    if (loseFirstResponse) {
      loseFirstResponse = false;
      await route.abort('failed');
      return;
    }
    await route.fulfill({ response });
  });

  await page.locator('#entry-amount').fill('12.34');
  await page.locator('#entry-memo').fill(entryMemo);
  await page.getByRole('button', { name: 'Add entry' }).click();
  await expect(page.getByRole('button', { name: 'Retry previous write' })).toBeVisible();
  const storedOperation = await page.evaluate(() => {
    const key = Object.keys(sessionStorage).find(item => item.startsWith('euroflow:pending-ledger-write:'));
    return key ? JSON.parse(sessionStorage.getItem(key)!) as Record<string, unknown> : null;
  });
  expect(storedOperation).not.toBeNull();
  expect(Object.keys(storedOperation!).sort()).toEqual(['body', 'key', 'method', 'path']);
  await expect.poll(() => requests).toBe(1);

  await page.reload();
  await expect(page.getByRole('button', { name: 'Retry previous write' })).toBeVisible();
  const register = page.getByRole('region', { name: `Register for ${accountName}` });
  await expect(register.getByText(entryMemo, { exact: true })).toHaveCount(1);
  expect(requests).toBe(1);

  await page.getByRole('button', { name: 'Retry previous write' }).click();
  await expect(page.getByText('Previous ledger write confirmed.')).toBeVisible();
  await expect(register.getByText(entryMemo, { exact: true })).toHaveCount(1);
  expect(requests).toBe(2);
  const remaining = await page.evaluate(() =>
    Object.keys(sessionStorage).filter(item => item.startsWith('euroflow:pending-ledger-write:')));
  expect(remaining).toEqual([]);
});
