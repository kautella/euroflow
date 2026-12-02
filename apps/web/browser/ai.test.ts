import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const transactionId = '8a76a734-8f7d-4c0c-89e2-dcb78045db9c';
const categoryId = '38f09b6d-f337-40d2-8cf4-ed20858f8ef4';
const proposalPreview = { confirmationId: '61199ae4-e56d-41c5-86aa-8820a3f10222', provider: 'openai', model: 'gpt-test',
  expiresAt: '2026-12-02T00:05:00.000Z', sent: { transactions: [{ reference: 'selection-1', date: '2026-12-01',
    amountCents: -1234, currency: 'EUR', payee: 'Synthetic Market', memo: 'Synthetic produce', category: null }],
  allowedCategories: [{ reference: 'category-1', name: 'Groceries', group: 'Living' }] } };

async function signedIn(page: Page, configured: boolean) {
  await page.clock.install({ time: new Date('2026-12-02T00:00:00.000Z') });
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
  await page.route('**/api/ai/proposals?status=pending', route => route.fulfill({ json: { proposals: [], nextCursor: null, total: 0, pendingCount: 0 } }));
  await page.route('**/api/ai/proposals?status=history', route => route.fulfill({ json: { proposals: [], nextCursor: null, total: 0, pendingCount: 0 } }));
  await page.route('**/api/ai/rules', route => route.fulfill({ json: { rules: [] } }));
  await page.goto('/#/insights');
  await expect(page.getByRole('heading', { name: 'AI assistance' })).toBeVisible();
}

test('AI is off before configuration while local review remains visible', async ({ page }) => {
  const providerRequests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).hostname === 'api.openai.com') providerRequests.push(request.url()); });
  await signedIn(page, false);
  await expect(page.getByText('AI is disabled. No prompt or household financial data is sent anywhere until an administrator configures the supported provider.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Prepare explanation preview' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Prepare category preview' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /Category proposals/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Proposal history' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Future category rules' })).toBeVisible();
  expect(providerRequests).toEqual([]);
});

test('server previews are shown before an explicit request and changing selections invalidates them', async ({ page }) => {
  let explanationRequest: unknown;
  let proposalRequest: unknown;
  await signedIn(page, true);
  await page.route('**/api/ai/explanations/preview', async route => route.fulfill({ status: 201, json: {
    confirmationId: 'f9da8bd4-43c9-4cda-9bd1-a2679d6f89ba', provider: 'openai', model: 'gpt-test',
    expiresAt: '2026-12-02T00:05:00.000Z', sent: { prompt: 'Explain this synthetic purchase', transactions: proposalPreview.sent.transactions },
  } }));
  await page.route('**/api/proposals/preview', route => route.fulfill({ status: 201, json: proposalPreview }));
  await page.route('**/api/ai/proposals/preview', route => route.fulfill({ status: 201, json: proposalPreview }));
  await page.route('**/api/ai/explanations', async route => {
    explanationRequest = route.request().postDataJSON();
    await route.fulfill({ json: { answer: 'Synthetic explanation.', provider: 'openai', model: 'gpt-test' } });
  });
  await page.route('**/api/ai/proposals', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { proposals: [], nextCursor: null, total: 0, pendingCount: 0 } });
    proposalRequest = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { proposals: [] } });
  });
  await page.getByText(/2026-12-01 · Synthetic Market/).locator('..').getByRole('checkbox').check();
  await page.getByRole('textbox', { name: 'Question' }).fill('Explain this synthetic purchase');
  await page.getByRole('button', { name: 'Prepare explanation preview' }).click();
  await expect(page.getByRole('heading', { name: /Explanation preview/ })).toBeVisible();
  await expect(page.locator('.ai-disclosure pre').first()).toContainText('selection-1');
  await expect(page.locator('.ai-disclosure pre').first()).not.toContainText('Do not send account');
  await expect(page.getByRole('button', { name: 'Confirm and send question' })).toBeDisabled();
  await page.getByRole('checkbox', { name: 'I reviewed this exact context and want to send it to OpenAI.' }).first().check();
  await page.getByRole('button', { name: 'Confirm and send question' }).click();
  await expect(page.getByText('Synthetic explanation.')).toBeVisible();
  expect(explanationRequest).toEqual({ confirmationId: 'f9da8bd4-43c9-4cda-9bd1-a2679d6f89ba', sendContext: true });

  await page.getByRole('button', { name: 'Prepare category preview' }).click();
  await expect(page.getByRole('heading', { name: /Category preview/ })).toBeVisible();
  await expect(page.locator('.ai-disclosure pre').last()).toContainText('category-1');
  await expect(page.getByRole('checkbox', { name: 'I reviewed this exact context and want to send it to OpenAI.' }).last()).toBeVisible();
  await page.getByRole('checkbox', { name: 'I reviewed this exact context and want to send it to OpenAI.' }).last().check();
  await page.getByRole('button', { name: 'Confirm and suggest categories' }).click();
  expect(proposalRequest).toEqual({ confirmationId: '61199ae4-e56d-41c5-86aa-8820a3f10222', sendContext: true });

  await page.getByRole('button', { name: 'Prepare explanation preview' }).click();
  await page.getByRole('textbox', { name: 'Question' }).fill('A changed question');
  await expect(page.getByText('The question or selection changed. Prepare a new preview before sending.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Confirm and send question' })).toBeDisabled();
});
