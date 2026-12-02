import { expect, test } from '@playwright/test';

test('skip link is keyboard accessible and the shell fits a small viewport', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.route('**/api/access', route => route.fulfill({ json: {
    phase: 'signed-in', setupAvailable: false, mailAvailable: true, serverTime: '2026-12-02T00:00:00.000Z',
    identity: { household: 'Synthetic household', member: { id: 'e0641417-a5d3-4f4e-9fef-5cb5b61382e5', email: 'admin@example.test', role: 'ADMIN' },
      session: { id: '70261106-3426-4458-ab2c-dcbaf4e760e2', expiresAt: '2026-12-09T00:00:00.000Z' } },
  } }));
  await page.route('**/api/accounts', route => route.fulfill({ json: [{
    id: '1c92f8f2-6a1e-42af-b15b-4ca37815f9f1', name: 'Synthetic current account', type: 'CHECKING', currency: 'EUR',
    openingBalanceCents: 50000, clearedBalanceCents: 50000, balanceCents: 50000, version: 1,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  }] }));
  await page.goto('/');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  for (let tab = 0; tab < 10 && !(await skip.evaluate(element => element === document.activeElement)); tab++) {
    await page.keyboard.press('Tab');
  }
  await expect(skip).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#content')).toBeFocused();
  await page.getByRole('link', { name: 'Accounts', exact: true }).click();
  const table = page.getByRole('region', { name: 'Ledger accounts' });
  await expect(table).toBeVisible();
  expect(await table.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
