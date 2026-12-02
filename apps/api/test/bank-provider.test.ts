import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import test from 'node:test';
import { enableBanking, mockBankProvider } from '../src/banks/provider.js';

test('synthetic provider keeps the consent return local and exposes only synthetic account activity', async () => {
  const provider = mockBankProvider();
  const redirect = await provider.startAuth('Sandbox', 'FI', 'http://localhost/api/banks/callback', 'opaque-state');
  assert.match(redirect, /code=mock-code/);
  assert.match(redirect, /state=opaque-state/);
  const session = await provider.exchange('mock-code');
  assert.equal(session.accounts[0]?.uid, 'mock-account-eur');
  assert.equal((await provider.transactions('mock-account-eur', '2026-01-01', '2026-12-31'))[0]?.transaction_id, 'mock-tx-001');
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
  await provider.startAuth('Example Bank', 'PT', 'https://euroflow.example/api/banks/callback', 'state');
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.url, 'https://api.enablebanking.com/auth');
  assert.equal(seen[0]?.method, 'POST');
  assert.equal(JSON.parse(Buffer.from(seen[0]!.authorization.split('.')[1]!, 'base64url').toString()).aud, 'api.enablebanking.com');
  assert.ok(seen.every(call => !/payments|transfer/i.test(call.url)));
});
