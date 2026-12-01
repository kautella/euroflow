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

test('a pending ledger write survives reload for the same actor without replaying automatically', async t => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  const calls: { key: string | null; session: string | null; body: BodyInit | null | undefined }[] = [];
  const applied = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (_path: string, options: RequestInit) => {
    const headers = new Headers(options.headers);
    const key = headers.get('X-Idempotency-Key');
    calls.push({
      key,
      session: headers.get('X-Euroflow-Session'),
      body: options.body,
    });
    assert.ok(key);
    if (!applied.has(key)) {
      applied.add(key);
      throw new TypeError('Response lost after commit');
    }
    return Response.json({ id: 'synthetic-transfer' }, { status: 201 });
  });

  const body = { fromAccountId: 'account-a', toAccountId: 'account-b', amountCents: 2_500 };
  const first = { memberId: 'original-actor', sessionId: 'old-session-credential' };
  const renewed = { ...first, sessionId: 'new-session-credential' };
  const other = { memberId: 'different-actor', sessionId: 'other-session' };
  const initialWriter = createLedgerWriter(storage);
  await assert.rejects(initialWriter.write('/transfers', 'POST', body, first), /Response lost/);
  const key = `euroflow:pending-ledger-write:${first.memberId}`;
  const saved = storage.getItem(key);
  assert.ok(saved);
  assert.equal(saved.includes(first.sessionId), false);
  assert.equal(saved.includes('cookie'), false);
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ['body', 'key', 'method', 'path']);

  const reloadedWriter = createLedgerWriter(storage);
  assert.equal(reloadedWriter.hasPending(first.memberId), true);
  assert.equal(reloadedWriter.hasPending(other.memberId), false);
  assert.equal(calls.length, 1);
  assert.equal(await reloadedWriter.retry(other), false);
  assert.equal(calls.length, 1);

  assert.equal(await reloadedWriter.retry(renewed), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].key, calls[1].key);
  assert.equal(calls[1].session, renewed.sessionId);
  assert.equal(calls[0].body, JSON.stringify(body));
  assert.equal(calls[1].body, calls[0].body);
  assert.equal(storage.getItem(key), null);
  assert.equal(applied.size, 1);
});

for (const retry of ['retry button', 'form resubmission']) {
  test(`a lost ledger response replays under a new session via ${retry}`, async t => {
    const writer = createLedgerWriter();
    const calls: { path: string; method?: string; key: string | null; body?: BodyInit | null }[] = [];
    const sessions: (string | null)[] = [];
    const applied = new Set<string>();
    t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
      const headers = new Headers(options.headers);
      const key = headers.get('X-Idempotency-Key');
      sessions.push(headers.get('X-Euroflow-Session'));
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
    const first = { memberId: 'original-actor', sessionId: 'original-session' };
    const renewed = { ...first, sessionId: 'renewed-session' };
    const other = { memberId: 'different-actor', sessionId: 'different-session' };
    await assert.rejects(writer.write('/transactions', 'POST', body, first, confirmed), /Response lost/);
    assert.equal(writer.hasPending(first.memberId), true);
    assert.equal(writer.hasPending(other.memberId), false);
    await assert.rejects(writer.write('/transactions', 'POST', { ...body, amountCents: 500 }, renewed), /write_pending/);
    assert.equal(await writer.retry(other), false);
    if (retry === 'retry button') {
      assert.equal(await writer.retry(renewed), true);
    } else {
      await writer.write('/transactions', 'POST', body, renewed);
    }
    assert.deepEqual(calls, [calls[0], calls[0]]);
    assert.deepEqual(sessions, [first.sessionId, renewed.sessionId]);
    assert.equal(confirmed.mock.callCount(), 0);
    assert.equal(applied.size, 1);
    assert.equal(writer.hasPending(first.memberId), false);
  });
}
