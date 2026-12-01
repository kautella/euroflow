import assert from 'node:assert/strict';
import test from 'node:test';
import { readReadiness } from '../src/readiness';

test('the shell reads readiness from its own origin', async () => {
  const result = await readReadiness(async url => {
    assert.equal(url, '/api/ready');
    return Response.json({ status: 'ready' });
  });
  assert.equal(result, 'ready');
});

test('failed, unexpected and unreachable responses show unavailable', async () => {
  for (const response of [
    Response.json({ status: 'ready' }, { status: 503 }),
    Response.json({ status: 'unknown' }),
    new Response('bad gateway'),
  ]) {
    assert.equal(await readReadiness(async () => response), 'unavailable');
  }
  assert.equal(await readReadiness(async () => { throw new TypeError('offline'); }), 'unavailable');
});
