import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const transactionId = '8a76a734-8f7d-4c0c-89e2-dcb78045db9c';
const categoryId = '38f09b6d-f337-40d2-8cf4-ed20858f8ef4';

async function signedIn(page: Page, configured: boolean) {
  await page.route('**/api/access', route => route.fulfill({ json: {
    phase: 'signed-in', setupAvailable: false, mailAvailable: true, serverTime: '2026-12-02T00:00:00.000Z',
    identity: { household: 'Synthetic household', member: { id: 'e0641417-a5d3-4f4e-9fef-5cb5b61382e5', email: 'admin@example.test', role: 'ADMIN' },
      session: { id: '70261106-3426-4458-ab2c-dcbaf4e760e2', expiresAt: '2026-12-09T00:00:00.000Z' } },
  } }));
  await page.route('**/api/ai/config', route => route.fulfill({ json: { configured, provider: configured ? 'openai' : null,
    model: configured ? 'gpt-test' : null, credentialStored: configured } }));
  await page.route('**/api/budget/2026-12', route => route.fulfill({ json: {
    month: '2026-12', groups: [{ id: 'group', name: 'Living', position: 0, assignedCents: 0, activityCents: 0,
      availableCents: 0, categories: [{ id: categoryId, name: 'Groceries', position: 0, assignmentVersion: 0,
        assignedCents: 0, activityCents: 0, availableCents: 0 }] }],
    activity: [{ entryId: transactionId, version: 3, date: '2026-12-01', payee: 'Synthetic Market', memo: 'Synthetic produce',
      account: 'Do not send account', locked: false, splitId: null, amountCents: -1234, description: 'Synthetic Market',
      categoryId: null, categoryName: null, openingSettlement: false }],
  } }));
  await page.route('**/api/ai/proposals', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { proposals: [] } });
    return route.fulfill({ status: 201, json: { proposals: [] } });
  });
  await page.route('**/api/ai/rules', route => route.fulfill({ json: { rules: [] } }));
  await page.route('**/api/ai/explanations', route => route.fulfill({ json: { answer: 'Synthetic explanation.' } }));
  await page.goto('/#/insights');
  await expect(page.getByRole('heading', { name: 'AI assistance' })).toBeVisible();
}

test('AI is off before configuration and no send is enabled', async ({ page }) => {
  const providerRequests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).hostname === 'api.openai.com') providerRequests.push(request.url()); });
  await signedIn(page, false);
  await expect(page.getByText('AI is disabled. No prompt or household financial data is sent anywhere until an administrator configures a provider.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send question' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Suggest categories' })).toHaveCount(0);
  expect(providerRequests).toEqual([]);
});

test('AI request context is reviewable and explicit before submitting', async ({ page }) => {
  let explanationRequest: unknown;
  let proposalRequest: unknown;
  await signedIn(page, true);
  await page.route('**/api/ai/explanations', async route => {
    explanationRequest = route.request().postDataJSON();
    await route.fulfill({ json: { answer: 'Synthetic explanation.' } });
  });
  await page.route('**/api/ai/proposals', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { proposals: [] } });
    proposalRequest = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { proposals: [] } });
  });
  await page.getByText(/2026-12-01 · Synthetic Market/).locator('..').getByRole('checkbox').check();
  await page.getByRole('textbox', { name: 'Question' }).fill('Explain this synthetic purchase');
  await page.getByText('Review question context').click();
  await page.getByText('Review category proposal context').click();
  await expect(page.locator('.ai-disclosure pre').nth(0)).toContainText('selection-1');
  await expect(page.locator('.ai-disclosure pre').nth(1)).toContainText('category-1');
  await expect(page.locator('.ai-disclosure pre').nth(0)).not.toContainText('Do not send account');
  await expect(page.getByRole('button', { name: 'Send question' })).toBeDisabled();
  await page.getByRole('checkbox', { name: 'I reviewed this information and want to send it to OpenAI.' }).check();
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect(page.getByText('Synthetic explanation.')).toBeVisible();
  expect(explanationRequest).toEqual({ prompt: 'Explain this synthetic purchase', transactionIds: [transactionId], sendContext: true });
  await page.getByRole('button', { name: 'Suggest categories' }).click();
  expect(proposalRequest).toEqual({ transactionIds: [transactionId], sendContext: true });
});
