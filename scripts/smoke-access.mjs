import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { log } from 'node:console';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';

const mode = process.argv[2];
assert.ok(['fresh', 'restart'].includes(mode), 'Run with fresh or restart');

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], { encoding: 'utf8' }).trim();
}

function setting(name) {
  return compose('exec', '-T', 'app', 'printenv', name);
}

assert.equal(setting('EUROFLOW_MAIL'), 'capture');
assert.equal(setting('NODE_ENV'), 'development');

const app = 'http://' + compose('port', 'app', '3000');
const inbox = 'http://' + compose('port', 'mailpit', '8025');
const bootstrapEmail = 'ComposeAdmin@example.test';
const recoveryEmail = 'ComposeRecovery@example.test';
const browserEmail = 'ComposeBrowser@example.test';
const offlineEmail = 'ComposeOffline@example.test';
const email = mode === 'fresh' ? bootstrapEmail : recoveryEmail;

function server(path, input, cookie, sessionId) {
  return globalThis.fetch(app + '/api' + path, {
    signal: globalThis.AbortSignal.timeout(6000),
    method: input ? 'POST' : 'GET',
    headers: {
      ...(input && { Origin: app, 'Content-Type': 'application/json' }),
      ...(cookie && { Cookie: cookie }),
      ...(sessionId && { 'X-Euroflow-Session': sessionId }),
    },
    body: input && JSON.stringify(input),
  });
}

async function json(url) {
  const response = await globalThis.fetch(inbox + url, { signal: globalThis.AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  return response.json();
}

async function latestMail() {
  const { messages } = await json('/api/v1/messages');
  return messages.find(message => message.To.some(recipient => recipient.Address === email))?.ID;
}

const access = await server('/access');
assert.equal(access.status, 200);
assert.equal((await access.json()).phase, mode === 'fresh' ? 'setup' : 'login');
const previous = await latestMail();
const token = mode === 'fresh' ? setting('EUROFLOW_BOOTSTRAP_TOKEN') : undefined;
const issue = await server(mode === 'fresh' ? '/bootstrap/code' : '/login/code', { email, token });
assert.equal(issue.status, 202);
const { challenge } = await issue.json();

let messageId;
for (let remaining = 20; remaining > 0; remaining--) {
  messageId = await latestMail();
  if (messageId && messageId !== previous) break;
  await setTimeout(500);
}
assert.ok(messageId && messageId !== previous, 'Expected a newly delivered test message');
const message = await json('/api/v1/message/' + messageId);
const code = /Euroflow access code: (?<code>\d{8})/.exec(message.Text)?.groups.code;
assert.ok(code, 'Expected an eight-digit code');

const verify = await server(mode === 'fresh' ? '/bootstrap/complete' : '/login/verify', {
  email, challenge, code, ...(token && { token, name: 'Compose household' }),
});
assert.equal(verify.status, 204);
const cookie = verify.headers.get('set-cookie')?.split(';')[0];
assert.ok(cookie);
const signedIn = await server('/access', undefined, cookie);
const { identity } = await signedIn.json();
assert.equal(identity.household, 'Compose household');
assert.equal(identity.member.email, email);
assert.equal(identity.member.role, 'ADMIN');
if (mode === 'fresh') {
  for (const address of [recoveryEmail, browserEmail, offlineEmail]) {
    const invited = await server('/members', { email: address, role: 'ADMIN' }, cookie, identity.session.id);
    assert.equal(invited.status, 204);
  }
}
const roster = await server('/members', undefined, cookie);
assert.equal(roster.status, 200);
assert.deepEqual((await roster.json()).map(member => [member.email, member.role]), [
  [bootstrapEmail, 'ADMIN'], [browserEmail, 'ADMIN'], [offlineEmail, 'ADMIN'], [recoveryEmail, 'ADMIN'],
]);

log(`Compose ${mode} passed with a real SMTP delivery to Mailpit`);
