import assert from 'node:assert/strict';
import test from 'node:test';
import { linkFailed, RequestError, utc } from '../src/client';

test('distinguish a home-server failure from a permission rejection or disabled mail', () => {
  assert.equal(linkFailed(new TypeError('fetch failed')), true);
  assert.equal(linkFailed(new RequestError(503, 'unavailable')), true);
  assert.equal(linkFailed(new RequestError(503, 'mail_off')), false);
  assert.equal(linkFailed(new RequestError(403, 'admin_required')), false);
  assert.equal(utc('2026-12-01T10:00:01+01:00'), '2026-12-01 09:00:01');
});
