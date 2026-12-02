import { expect, test } from '@playwright/test';
import { signIn } from './session';

const admin = process.env.EUROFLOW_BROWSER_M4_ADMIN ?? 'ComposeRecovery@example.test';
test('shows a restart-consent path when the single-use provider continuation fails', async ({ page, request }) => {
  await signIn(page, request, admin, '/#/banks');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Status' }).click();
  let continuationCalled = false;
  await page.route('**/api/banks/continue', route => {
    continuationCalled = true;
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'bank_unavailable' }),
    });
  });
  await page.goto(`/#/banks?consent=${'a'.repeat(43)}`);
  await expect.poll(() => continuationCalled).toBe(true);
  await expect(page.getByRole('alert')).toContainText('This return link can be used only once. Choose the institution again and restart consent.');
  await page.getByRole('combobox', { name: 'Country' }).selectOption('PT');
  await page.getByRole('combobox', { name: 'Institution' }).selectOption('Enable Banking Sandbox');
  await expect(page.getByRole('button', { name: 'Restart bank consent' })).toBeEnabled();
});

test('administrator connects the synthetic bank, maps an account and reviews recurring occurrences', async ({ context, page, request }) => {
  await signIn(page, request, admin, '/#/accounts');
  const accountName = `Sandbox checking ${Date.now().toString(36)}`;
  await page.getByRole('textbox', { name: 'Name' }).fill(accountName);
  await page.getByRole('combobox', { name: 'Type' }).selectOption('CHECKING');
  await page.getByRole('textbox', { name: 'Opening balance' }).fill('0.00');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Account created.')).toBeVisible();

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Banks' }).click();
  await expect(page.getByRole('heading', { name: 'Bank connections' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Country' }).selectOption('PT');
  await page.getByRole('combobox', { name: 'Institution' }).selectOption('Enable Banking Sandbox');
  await page.getByRole('button', { name: 'Continue to bank consent' }).click();
  const connectionCard = page.locator('section.card').filter({ hasText: accountName });
  await expect(connectionCard.getByRole('heading', { name: 'Enable Banking Sandbox' })).toBeVisible();
  await connectionCard.getByRole('combobox', { name: 'Map Sandbox current account' }).selectOption({ label: accountName });
  await connectionCard.getByRole('button', { name: 'Map account' }).click();
  await expect(connectionCard.getByText(`Mapped to ${accountName}`)).toBeVisible();
  await connectionCard.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByText(/Synthetic sandbox purchase/)).toBeVisible();
  await expect(page.getByText(/Enable Banking Sandbox · .*Synthetic sandbox purchase/)).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText('Offline · read-only', { exact: true })).toBeVisible();
  await expect(connectionCard.getByRole('button', { name: 'Sync now' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Mark reviewed' })).toBeDisabled();
  await context.setOffline(false);
  await expect(connectionCard.getByRole('button', { name: 'Sync now' })).toBeEnabled();

  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Recurring' }).click();
  await page.getByRole('combobox', { name: 'Account' }).selectOption({ label: accountName });
  const description = `Synthetic monthly bill ${Date.now().toString(36)}`;
  await page.getByRole('textbox', { name: 'Description' }).fill(description);
  await page.getByRole('spinbutton', { name: 'Amount in cents' }).fill('-1250');
  await page.getByRole('button', { name: 'Save template' }).click();
  const templates = page.getByRole('heading', { name: 'Templates' }).locator('..');
  await expect(templates.getByText(description)).toBeVisible();
  const upcoming = page.getByRole('heading', { name: 'Upcoming occurrences' }).locator('..');
  const due = upcoming.locator('.m4-row').filter({ hasText: description }).first();
  await expect(due).toBeVisible();
  const confirm = due.getByRole('button', { name: 'Review and create entry' });
  await context.setOffline(true);
  await expect(page.getByText('Offline · read-only', { exact: true })).toBeVisible();
  await expect(confirm).toBeDisabled();
  await context.setOffline(false);
  await confirm.click();
  await expect(templates.getByText(description)).toBeVisible();
});
