import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { configureMail } from '../src/access/mail.js';

test('local capture requires development and a reserved test recipient', async () => {
  assert.equal(configureMail({}), undefined);
  assert.throws(() => configureMail({ NODE_ENV: 'production', EUROFLOW_MAIL: 'capture' }), /only in development/);
  const capture = configureMail({ NODE_ENV: 'development', EUROFLOW_MAIL: 'capture' })!;
  await assert.rejects(() => capture('external@example.invalid', '00000000'), /requires a .test recipient/);
});

test('SMTP fails closed when the relay cannot upgrade to TLS', async t => {
  const commands: string[] = [];
  const listener = createServer(socket => {
    socket.setEncoding('utf8');
    socket.write('220 relay.example.test ESMTP\r\n');
    socket.on('data', data => {
      const command = String(data).trim();
      commands.push(command);
      if (command.startsWith('EHLO ')) socket.write('250-relay.example.test\r\n250 AUTH PLAIN\r\n');
      else socket.end('454 TLS unavailable\r\n');
    });
  });
  listener.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => { listener.close(() => resolve()); }));
  await once(listener, 'listening');
  const send = configureMail({
    EUROFLOW_MAIL: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_TLS: 'starttls',
    SMTP_PORT: String((listener.address() as AddressInfo).port), SMTP_USER: 'sender@example.test',
    SMTP_PASSWORD: 'synthetic-only', SMTP_FROM: 'sender@example.test',
  })!;
  await assert.rejects(() => send('recipient@example.test', '00000000'));
  assert.ok(commands.includes('STARTTLS'));
  assert.ok(!commands.some(line => /^(AUTH|MAIL FROM)\b/.test(line)));
});
