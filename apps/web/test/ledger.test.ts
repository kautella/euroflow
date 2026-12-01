import assert from 'node:assert/strict';
import test from 'node:test';
import { createLedgerWriter, money, parseMoney } from '../src/client';

test('parse euro amounts into exact integer cents', () => {
  assert.equal(parseMoney('12'), 1_200);
  assert.equal(parseMoney('12.3'), 1_230);
  assert.equal(parseMoney('12.34'), 1_234);
  assert.equal(parseMoney('1,234.56'), 123_456);
  assert.equal(parseMoney('12,34'), 1_234);
  assert.equal(parseMoney('-0,50'), -50);
  assert.equal(parseMoney('1,234'), null);
  assert.equal(parseMoney('12,34.56'), null);
  assert.equal(parseMoney('1 2.34'), null);
  assert.equal(parseMoney('  -0.50 '), -50);
  assert.equal(parseMoney('0'), 0);
  assert.equal(parseMoney('0.00'), 0);
  assert.equal(parseMoney('1.234'), null);
  assert.equal(parseMoney('12.'), null);
  assert.equal(parseMoney('.50'), null);
  assert.equal(parseMoney('abc'), null);
  assert.equal(parseMoney(''), null);
});

test('format cent balances without floating point drift', () => {
  assert.equal(money(0, 'EUR'), '€0.00');
  assert.equal(money(123_456, 'EUR'), '€1,234.56');
  assert.equal(money(-123_456, 'EUR'), '-€1,234.56');
  assert.equal(money(1, 'EUR'), '€0.01');
  assert.equal(money(999_999_999, 'EUR'), '€9,999,999.99');
});

test('a lost ledger response replays the original request without a second write', async t => {
  const writer = createLedgerWriter();
  const calls: { path: string; method?: string; key: string | null; body?: BodyInit | null }[] = [];
  const applied = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    const key = new Headers(options.headers).get('X-Idempotency-Key');
    calls.push({ path, method: options.method, key, body: options.body });
    assert.ok(key);
    if (!applied.has(key)) {
      applied.add(key);
      throw new TypeError('Response lost after commit');
    }
    return Response.json({ id: 'synthetic-entry' }, { status: 201 });
  });
  const body = { accountId: 'synthetic-account', amountCents: 1234 };
  const confirmed = t.mock.fn();
  await assert.rejects(writer.write('/transactions', 'POST', body, 'session', confirmed), /Response lost/);
  assert.equal(writer.hasPending('session'), true);
  await assert.rejects(writer.write('/transactions', 'POST', { ...body, amountCents: 500 }, 'session'), /write_pending/);
  assert.equal(await writer.retry('different session'), false);
  assert.equal(await writer.retry('session'), true);
  assert.deepEqual(calls, [calls[0], calls[0]]);
  assert.equal(confirmed.mock.callCount(), 1);
  assert.equal(applied.size, 1);
  assert.equal(writer.hasPending('session'), false);
});
