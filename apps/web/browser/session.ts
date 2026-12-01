import { expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

const inbox = process.env.EUROFLOW_BROWSER_MAIL_URL ?? 'http://127.0.0.1:8025';

type Message = { ID: string; To: { Address: string }[] };

export async function signIn(page: Page, request: APIRequestContext, email: string, path: string) {
  async function messageIds() {
    const response = await request.get(inbox + '/api/v1/messages');
    expect(response.ok()).toBe(true);
    const { messages } = await response.json() as { messages: Message[] };
    return messages.filter(message => message.To.some(recipient => recipient.Address === email))
      .map(message => message.ID);
  }

  await page.goto(path);
  await expect(page.getByRole('heading', { name: 'Sign in to Euroflow' })).toBeVisible();
  const previous = new Set(await messageIds());
  await page.getByRole('textbox', { name: 'Email address' }).fill(email);
  await page.getByRole('button', { name: 'Send code' }).click();

  let code: string | undefined;
  await expect.poll(async () => {
    const id = (await messageIds()).find(messageId => !previous.has(messageId));
    if (!id) return '';
    const message = await request.get(inbox + '/api/v1/message/' + id);
    expect(message.ok()).toBe(true);
    code = /Euroflow access code: (?<code>\d{8})/.exec((await message.json()).Text)?.groups?.code;
    return code ?? '';
  }).toMatch(/^\d{8}$/);
  await page.getByRole('textbox', { name: 'One-time code' }).fill(code!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
}
