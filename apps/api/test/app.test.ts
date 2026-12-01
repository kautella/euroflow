import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../src/app.js';

test('liveness does not require the database', async (t) => {
  let checks = 0;
  const app = buildApp(async () => { checks++; });
  t.after(() => app.close());
  const response = await app.inject('/api/health');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: 'ok' });
  assert.equal(checks, 0);
});

test('readiness follows database loss and recovery', async (t) => {
  let connected = true;
  const app = buildApp(async () => {
    if (!connected) throw new Error('private database details');
  });
  t.after(() => app.close());
  for (const available of [true, false, true]) {
    connected = available;
    const response = await app.inject('/api/ready');
    assert.equal(response.statusCode, available ? 200 : 503);
    assert.deepEqual(response.json(), { status: available ? 'ready' : 'unavailable' });
    assert.equal(response.headers['cache-control'], 'no-store');
  }
});
