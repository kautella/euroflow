import { expect, test } from '@playwright/test';
import { signIn } from './session';

const admin = process.env.EUROFLOW_BROWSER_OFFLINE_ADMIN
  ?? process.env.EUROFLOW_BROWSER_ADMIN ?? 'ComposeAdmin@example.test';

test('the loaded roster becomes read-only offline and editing returns on reconnect', async ({ context, page, request }) => {
  await signIn(page, request, admin, '/#/household');

  const roster = page.getByRole('region', { name: 'Household members' });
  const member = roster.getByRole('rowheader').filter({ hasText: admin });
  const add = page.getByRole('button', { name: 'Add member' });
  const email = page.getByRole('textbox', { name: 'Email address' });
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  await expect(member).toBeVisible();
  await expect(add).toBeEnabled();

  await context.setOffline(true);
  await expect(page.getByText('Offline · read-only', { exact: true })).toBeVisible();
  await expect(member).toBeVisible();
  await expect(add).toBeDisabled();
  await expect(email).toBeDisabled();
  await expect(signOut).toBeDisabled();

  await context.setOffline(false);
  await expect(page.getByText('LAN connected', { exact: true })).toBeVisible();
  await expect(member).toBeVisible();
  await expect(add).toBeEnabled();
  await expect(email).toBeEnabled();
  await expect(signOut).toBeEnabled();

  const revoke = page.waitForResponse(response => response.request().method() === 'DELETE'
    && new URL(response.url()).pathname.startsWith('/api/sessions/'));
  await signOut.click();
  const response = await revoke;
  expect(response.request().postData()).toBeNull();
  expect(response.status()).toBe(204);
  await expect(page.getByRole('heading', { name: 'Sign in to Euroflow' })).toBeVisible();
});
