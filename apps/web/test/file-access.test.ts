import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isFileServingAllowed, resolveConfig } from 'vite';

test('Vite serves frontend files and blocks private workspace files', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const config = await resolveConfig({ root }, 'serve');
  const canServe = (path: string) =>
    isFileServingAllowed(config, fileURLToPath(new URL(path, import.meta.url)));

  assert.ok(canServe('../src/main.tsx'));
  for (const privatePath of ['.brain/README.md', '.env.local', '.git/config', '.npmrc', 'server.key']) {
    assert.equal(canServe(`../../../${privatePath}`), false, privatePath);
  }
});
