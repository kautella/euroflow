import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import { enableBanking, mockBankProvider } from '../src/banks/provider.js';

test('synthetic provider keeps the consent return local and exposes only synthetic account activity', async () => {
  const provider = mockBankProvider();
  const redirect = await provider.startAuth('Sandbox', 'FI', 'http://localhost/api/banks/callback', 'opaque-state', new Date(Date.now() + 86400_000).toISOString());
  assert.match(redirect, /code=mock-code/);
  assert.match(redirect, /state=opaque-state/);
  const session = await provider.exchange('mock-code');
  assert.match(session.accounts[0]?.uid ?? '', /^mock-account-eur-/);
  const transactions = await provider.transactions('mock-account-eur', '2026-01-01', '2026-12-31');
  assert.equal(transactions.items[0]?.transaction_id, 'mock-tx-001');
  assert.equal(transactions.continuationKey, null);
  assert.ok((await provider.institutions())[0]?.maximum_consent_validity);
});

test('provider requests use Enable Banking JWT signing and only account-information endpoints', async () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const seen: { url: string; method: string; authorization: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input); const headers = new Headers(init?.headers); const token = headers.get('authorization')!.slice(7);
    const [head, body, signature] = token.split('.');
    assert.ok(verify('RSA-SHA256', Buffer.from(`${head}.${body}`), keys.publicKey, Buffer.from(signature!, 'base64url')));
    seen.push({ url, method: init?.method ?? 'GET', authorization: headers.get('authorization')! });
    return new Response(JSON.stringify({ url: 'https://bank.example/auth' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const provider = enableBanking('test-app', privateKey, fetcher);
  await provider.startAuth('Example Bank', 'PT', 'https://euroflow.example/api/banks/callback', 'state', new Date(Date.now() + 86400_000).toISOString());
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.url, 'https://api.enablebanking.com/auth');
  assert.equal(seen[0]?.method, 'POST');
  assert.equal(JSON.parse(Buffer.from(seen[0]!.authorization.split('.')[1]!, 'base64url').toString()).aud, 'api.enablebanking.com');
  assert.ok(seen.every(call => !/payments|transfer/i.test(call.url)));
});

test('live institution envelopes normalize and pagination returns its unfinished continuation key', async () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const urls: string[] = [];
  const fetcher: typeof fetch = async input => {
    const url = String(input); urls.push(url);
    if (url.endsWith('/aspsps')) return new Response(JSON.stringify({ aspsps: [{ name: 'Sandbox', country: 'PT', maximum_consent_validity: 3600 }] }));
    return new Response(JSON.stringify({ transactions: [], continuation_key: `page-${urls.length}` }));
  };
  const provider = enableBanking('test-app', privateKey, fetcher);
  const institutions = await provider.institutions();
  assert.equal(institutions[0]?.name, 'Sandbox');
  assert.equal(institutions[0]?.maximum_consent_validity, 3600);
  const page = await provider.transactions('remote', '2026-01-01', '2026-01-31');
  assert.equal(urls.length, 12, 'initial page plus the ten page continuation bound');
  assert.equal(page.continuationKey, 'page-12', 'remaining history is reported for a later sync');
  assert.ok(urls.slice(2).every(url => url.includes('date_from=2026-01-01') && url.includes('date_to=2026-01-31')));
});

test('bank requests reject redirects, have a deadline and hide provider response bodies', async () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  let init: RequestInit | undefined; let bodyCancelled = false;
  const provider = enableBanking('test-app', privateKey, async (_input, options) => {
    init = options;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('sensitive provider diagnostic')); },
      cancel() { bodyCancelled = true; },
    }), { status: 503 });
  });
  await assert.rejects(() => provider.institutions(), error => {
    assert.equal((error as Error).message, 'provider_503');
    assert.equal((error as Error).message.includes('sensitive'), false);
    return true;
  });
  assert.equal(init?.redirect, 'error');
  assert.ok(init?.signal instanceof AbortSignal);
  assert.equal((init?.signal as AbortSignal).aborted, true);
  assert.equal(bodyCancelled, true);
});

test('bank network failures reject without exposing request credentials', async () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const provider = enableBanking('test-app', privateKey, async () => { throw new TypeError('network unavailable'); });
  await assert.rejects(() => provider.institutions(), /network unavailable/);
});

test('bank provider requests abort when their deadline expires', async () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const provider = enableBanking('test-app', privateKey, async (_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  }), 5);
  await assert.rejects(() => provider.institutions(), { name: 'AbortError' });
});
