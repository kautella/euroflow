import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { PrismaPg } from '@prisma/adapter-pg';
import { buildApp } from '../src/app.js';
import { deriveKey, fingerprint } from '../src/access/keys.js';
import { secretStore } from '../src/access/secrets.js';
import { PrismaClient } from '../src/generated/prisma/client.js';

const origin = 'https://euroflow.example.test';
const setupToken = randomBytes(32).toString('hex');
const key = randomBytes(32);
const owner = 'Owner@example.test';
const alternate = 'Later@example.test';
const family = 'Family@example.test';
const unaffected = 'Guest@example.test';
const expiredAddress = 'Expiry@example.test';
const exhaustedAddress = 'Guesses@example.test';

function database(variable: string) {
  const connectionString = process.env[variable];
  if (!connectionString || new URL(connectionString).pathname !== '/euroflow_access_test') {
    throw new Error(`${variable} must target a disposable euroflow_access_test database`);
  }
  return new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}

function different(code: string) {
  return code === '00000000' ? '00000001' : '00000000';
}

test('one household, individual identities and revocable access', { timeout: 15_000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const admin = database('TEST_DB_ADMIN');
  const db = database('TEST_DB_RUNTIME');
  const mailbox = new Map<string, string>();
  let completeFirstSend!: () => void;
  const firstDelivery = new Promise<void>(resolve => { completeFirstSend = resolve; });
  let firstMail = true;
  const app = buildApp(async () => { await db.$queryRaw`SELECT 1`; }, {
    db, origin, bootstrapToken: setupToken, codeKey: deriveKey(key, 'email-codes'),
    mail: async (recipient, code) => {
      mailbox.set(recipient, code);
      if (firstMail) {
        firstMail = false;
        await firstDelivery;
      }
    },
    mailFailure: () => assert.fail('Unexpected mail failure'),
  });
  t.after(async () => {
    completeFirstSend();
    await app.close();
    await Promise.all([db.$disconnect(), admin.$disconnect()]);
  });
  assert.equal(await admin.household.count(), 0, 'start from a freshly migrated database');

  function get(url: string, cookie?: string) {
    return app.inject({ url, headers: cookie ? { cookie } : {} });
  }
  async function sessionFor(cookie: string) {
    const token = cookie.slice(cookie.indexOf('=') + 1);
    const session = await admin.loginSession.findUnique({ where: { fingerprint: fingerprint(token) }, select: { id: true } });
    assert.ok(session, 'expected the tab cookie to identify a session');
    return session.id;
  }
  async function write(method: 'POST' | 'PATCH' | 'DELETE', url: string, payload: object,
    cookie?: string, site = origin, shownSession?: string) {
    // A tab sends the session it rendered with, normally the cookie's session unless a test overrides it.
    const session = shownSession ?? (cookie ? await sessionFor(cookie) : undefined);
    return app.inject({
      method, url, payload,
      headers: { origin: site, ...(cookie ? { cookie } : {}), ...(session ? { 'x-euroflow-session': session } : {}) },
    });
  }
  async function send(email: string, bootstrap = false) {
    mailbox.delete(email);
    const response = await write('POST', bootstrap ? '/api/bootstrap/code' : '/api/login/code',
      bootstrap ? { email, token: setupToken } : { email });
    assert.equal(response.statusCode, 202, response.body);
    assert.deepEqual(Object.keys(response.json()), ['challenge']);
    return { email, challenge: response.json().challenge as string, code: mailbox.get(email) };
  }
  function cookieFrom(response: Awaited<ReturnType<typeof write>>) {
    assert.equal(response.statusCode, 204, response.body);
    const header = String(response.headers['set-cookie']);
    assert.match(header, /^__Host-euroflow=[0-9a-f]{64};/);
    assert.match(header, /HttpOnly; Secure; SameSite=Strict/);
    return header.split(';')[0];
  }
  async function authenticate(email: string) {
    return cookieFrom(await write('POST', '/api/login/verify', await send(email)));
  }
  async function access(cookie: string) {
    return (await get('/api/access', cookie)).json().identity;
  }

  const contract = await get('/api/openapi.json');
  assert.equal(contract.statusCode, 200);
  assert.ok(contract.json().paths['/api/members'].post.responses['204']);
  const initial = await get('/api/access');
  assert.equal(initial.json().phase, 'setup');
  assert.equal(initial.headers['cache-control'], 'no-store');
  assert.equal((await write('POST', '/api/bootstrap/code', { email: owner, token: setupToken }, undefined, 'https://wrong.example.test')).statusCode, 403);
  assert.equal((await write('POST', '/api/bootstrap/code', { email: owner, token: 'wrong' })).json().error, 'setup_token');
  assert.equal(mailbox.size, 0);

  const first = await send(owner, true);
  completeFirstSend();
  assert.match(first.code!, /^\d{8}$/);
  const second = await send(alternate, true);
  assert.match(second.code!, /^\d{8}$/);
  const setup = { ...first, challenge: first.challenge.toUpperCase(), name: 'Euroflow fixture', token: setupToken };
  assert.equal((await write('POST', '/api/bootstrap/complete', { ...setup, code: different(first.code!) })).statusCode, 401);

  const contenders = await Promise.all([
    write('POST', '/api/bootstrap/complete', setup),
    write('POST', '/api/bootstrap/complete', { ...second, token: setupToken, name: 'Other setup attempt' }),
  ]);
  assert.deepEqual(contenders.map(item => item.statusCode).sort(), [204, 409]);
  const adminCookie = cookieFrom(contenders.find(item => item.statusCode === 204)!);
  const administrator = await access(adminCookie);
  assert.equal(administrator.member.role, 'ADMIN');
  assert.equal(await admin.household.count(), 1);
  assert.equal(await admin.member.count(), 1);
  assert.equal((await get('/api/access')).json().phase, 'login');
  await assert.rejects(() => admin.household.create({ data: { id: 2, name: 'Forbidden direct insert' } }));
  assert.equal((await write('POST', '/api/bootstrap/code', { email: alternate, token: setupToken })).json().error, 'setup_complete');

  const membersUrl = '/api/members';
  assert.equal((await get(membersUrl)).statusCode, 401);
  assert.equal((await write('PATCH', `${membersUrl}/${administrator.member.id}`, { enabled: false }, adminCookie)).json().error, 'last_admin');
  const successor = 'Successor@example.test';
  const adminUrl = membersUrl + '/' + administrator.member.id;
  assert.equal((await write('POST', membersUrl, { email: successor, role: 'ADMIN' }, adminCookie)).statusCode, 204);
  const invitation = await send(successor);
  for (const change of [{ enabled: false }, { role: 'MEMBER' }]) {
    const response = await write('PATCH', adminUrl, change, adminCookie);
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error, 'last_admin');
  }
  for (const email of [family.replace('@example.test', '@EXAMPLE.TEST'), unaffected, expiredAddress, exhaustedAddress]) {
    assert.equal((await write('POST', membersUrl, { email, role: 'MEMBER' }, adminCookie)).statusCode, 204);
  }
  assert.equal((await write('POST', membersUrl, { email: family, role: 'ADMIN' }, adminCookie)).json().error, 'member_exists');
  const lowercase = await send(family.toLowerCase());
  assert.equal(lowercase.code, undefined);
  assert.equal((await write('POST', '/api/login/verify', { ...lowercase, code: '00000000' })).statusCode, 401);
  for (let n = 0; n < 2; n++) await send(family.toLowerCase());
  const limited = await write('POST', '/api/login/code', { email: family.toLowerCase() });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['retry-after'], '600');

  const challenge = await send(family);
  assert.match(challenge.code!, /^\d{8}$/);
  const hashed = await admin.emailCode.findUniqueOrThrow({ where: { id: challenge.challenge } });
  assert.match(hashed.proof, /^[0-9a-f]{64}$/);
  assert.notEqual(challenge.code, hashed.proof);
  const competing = await Promise.all([
    write('POST', '/api/login/verify', challenge), write('POST', '/api/login/verify', challenge),
  ]);
  assert.deepEqual(competing.map(item => item.statusCode).sort(), [204, 401]);
  const familyCookie = cookieFrom(competing.find(item => item.statusCode === 204)!);
  const identity = await access(familyCookie);
  assert.equal(identity.member.email, family);
  assert.equal(identity.household, administrator.household);
  const personUrl = `${membersUrl}/${identity.member.id}`;
  assert.equal((await write('POST', membersUrl, { email: 'forbidden@example.test', role: 'ADMIN' }, familyCookie)).statusCode, 403);
  assert.equal((await write('PATCH', personUrl, { role: 'ADMIN' }, familyCookie)).statusCode, 403);
  assert.equal((await write('PATCH', personUrl, { role: 'ADMIN' }, adminCookie)).statusCode, 204);
  assert.equal((await access(familyCookie)).member.role, 'ADMIN');
  assert.equal((await write('PATCH', personUrl, { role: 'MEMBER' }, adminCookie)).statusCode, 204);
  assert.equal((await write('PATCH', personUrl, { role: 'ADMIN' }, familyCookie)).statusCode, 403);

  const secondDevice = await authenticate(family);
  const secondSession = (await access(secondDevice)).session.id as string;

  // A stale tab keeps the session it rendered with. When another account signs in
  // in the same browser, its action must not run under the new cookie.
  const auditBefore = await admin.auditEntry.count();
  const shownByAdminTab = identity.session.id as string;
  const shownByFamilyTab = administrator.session.id as string;
  assert.notEqual(shownByAdminTab, administrator.session.id);
  assert.notEqual(shownByFamilyTab, identity.session.id);
  for (const attempt of [
    write('PATCH', personUrl, { role: 'ADMIN' }, adminCookie, origin, shownByAdminTab),
    write('POST', membersUrl, { email: 'stale@example.test', role: 'MEMBER' }, adminCookie, origin, shownByAdminTab),
    write('DELETE', `/api/sessions/${secondSession}`, {}, familyCookie, origin, shownByFamilyTab),
  ]) {
    const rejected = await attempt;
    assert.equal(rejected.statusCode, 409, rejected.body);
    assert.equal(rejected.json().error, 'session_mismatch');
  }
  const unbound = await app.inject({
    method: 'PATCH', url: personUrl, payload: { role: 'ADMIN' }, headers: { origin, cookie: adminCookie },
  });
  assert.equal(unbound.statusCode, 409);
  assert.equal(unbound.json().error, 'session_mismatch');
  assert.equal(await admin.auditEntry.count(), auditBefore);
  assert.equal((await admin.member.findUniqueOrThrow({
    where: { id: identity.member.id }, select: { role: true },
  })).role, 'MEMBER');
  assert.equal(await admin.member.count({ where: { email: 'stale@example.test' } }), 0);
  assert.equal((await get('/api/sessions', secondDevice)).statusCode, 200);

  const guestCookie = await authenticate(unaffected);
  const guest = await access(guestCookie);
  assert.equal((await write('DELETE', `/api/sessions/${guest.session.id}`, {}, familyCookie)).statusCode, 204);
  assert.ok(await access(guestCookie));
  const pending = await send(family);
  const disable = await write('PATCH', personUrl, { enabled: false }, adminCookie);
  assert.equal(disable.statusCode, 204);
  assert.equal((await get(membersUrl, familyCookie)).statusCode, 401);
  assert.equal((await get('/api/sessions', secondDevice)).statusCode, 401);
  assert.equal((await get(membersUrl, guestCookie)).json().some((m: { email: string }) => m.email === family), false);
  assert.ok(await access(adminCookie));
  assert.ok(await access(guestCookie));
  const event = await admin.auditEntry.findMany({ where: { requestId: String(disable.headers['x-request-id']) } });
  assert.deepEqual(event.filter(item => item.event === 'session.revoked').map(item => item.target).sort(),
    [identity.session.id, secondSession].sort());
  assert.ok(event.every(item => item.actorId === administrator.member.id));

  assert.equal((await write('PATCH', personUrl, { enabled: true }, adminCookie)).statusCode, 204);
  assert.equal((await access(familyCookie)), null);
  assert.equal((await write('POST', '/api/login/verify', pending)).statusCode, 401);
  // Advance past the issuing quota for this test without delaying the suite.
  await admin.authWindow.deleteMany();
  const restored = await authenticate(family);
  assert.equal((await access(restored)).member.email, family);

  const expired = await send(expiredAddress);
  await admin.emailCode.update({ where: { id: expired.challenge }, data: { expiresAt: new Date(0) } });
  assert.equal((await write('POST', '/api/login/verify', expired)).statusCode, 401);
  const exhausted = await send(exhaustedAddress);
  for (let n = 0; n < 5; n++) {
    assert.equal((await write('POST', '/api/login/verify', { ...exhausted, code: different(exhausted.code!) })).statusCode, 401);
  }
  assert.equal((await write('POST', '/api/login/verify', exhausted)).statusCode, 401);

  const secrets = secretStore(key);
  const label = 'fixture-credential';
  const value = 'testing-only-value';
  const auditContext = [administrator.member.id as string, randomUUID()] as const;
  await db.$transaction(tx => secrets.set(tx, label, value, ...auditContext));
  const sealed = await admin.householdSecret.findUniqueOrThrow({ where: { name: label } });
  assert.ok(!sealed.envelope.includes(value));
  assert.equal(await secrets.read(db, label), value);
  await assert.rejects(() => secretStore(randomBytes(32)).read(db, label));
  await admin.householdSecret.create({ data: { name: 'moved', envelope: sealed.envelope } });
  await assert.rejects(() => secrets.read(db, 'moved'));
  await db.$transaction(tx => secrets.remove(tx, label, ...auditContext));
  assert.equal(await secrets.read(db, label), null);
  const audit = await db.auditEntry.findMany();
  assert.ok(!JSON.stringify(audit).includes(value));
  assert.deepEqual(audit.filter(item => item.requestId === auditContext[1]).map(item => item.event).sort(),
    ['secret.deleted', 'secret.set']);
  await assert.rejects(() => db.auditEntry.deleteMany());

  const url = `/api/sessions/${guest.session.id}`;
  assert.equal((await app.inject({ method: 'DELETE', url, headers: { origin } })).statusCode, 401);
  assert.equal((await app.inject({
    method: 'DELETE', url, headers: { cookie: guestCookie, origin: 'https://elsewhere.example.test' },
  })).statusCode, 403);
  assert.equal((await app.inject({
    method: 'DELETE', url, headers: { cookie: guestCookie, origin, 'content-type': 'text/plain' }, payload: 'unexpected',
  })).statusCode, 415);
  assert.equal((await app.inject({
    method: 'DELETE', url, headers: { origin, cookie: guestCookie, 'x-euroflow-session': guest.session.id },
  })).statusCode, 204);
  assert.equal(await access(guestCookie), null);
  const status = await get('/api/access', guestCookie);
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().phase, 'login');
  assert.equal(status.headers['set-cookie'], undefined);
  assert.ok(await access(restored));
  await admin.loginSession.update({ where: { id: (await access(restored)).session.id }, data: { expiresAt: new Date(0) } });
  assert.equal(await access(restored), null);

  const successorCookie = cookieFrom(await write('POST', '/api/login/verify', invitation));
  const successorSession = (await access(successorCookie)).session.id;
  assert.equal((await write('DELETE', '/api/sessions/' + successorSession, {}, successorCookie)).statusCode, 204);
  assert.equal((await write('PATCH', adminUrl, { role: 'MEMBER' }, adminCookie)).statusCode, 204);
  assert.equal((await access(adminCookie)).member.role, 'MEMBER');
});
