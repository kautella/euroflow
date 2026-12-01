import { expect, test } from '@playwright/test';

const inbox = process.env.EUROFLOW_BROWSER_MAIL_URL ?? 'http://127.0.0.1:8025';
const admin = 'ComposeAdmin@example.test';

type Message = { ID: string; To: { Address: string }[] };

test('the loaded roster becomes read-only offline and editing returns on reconnect', async ({ context, page, request }) => {
  async function adminMessageIds() {
    const response = await request.get(inbox + '/api/v1/messages');
    expect(response.ok()).toBe(true);
    const { messages } = await response.json() as { messages: Message[] };
    return messages.filter(message => message.To.some(recipient => recipient.Address === admin)).map(message => message.ID);
  }

  await page.goto('/#/household');
  await expect(page.getByRole('heading', { name: 'Sign in to Euroflow' })).toBeVisible();
  const previous = new Set(await adminMessageIds());
  await page.getByRole('textbox', { name: 'Email address' }).fill(admin);
  await page.getByRole('button', { name: 'Send code' }).click();

  let code: string | undefined;
  await expect.poll(async () => {
    const id = (await adminMessageIds()).find(id => !previous.has(id));
    if (!id) return '';
    const message = await request.get(inbox + '/api/v1/message/' + id);
    expect(message.ok()).toBe(true);
    code = /Euroflow access code: (?<code>\d{8})/.exec((await message.json()).Text)?.groups?.code;
    return code ?? '';
  }).toMatch(/^\d{8}$/);
  await page.getByRole('textbox', { name: 'One-time code' }).fill(code!);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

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
