import { randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { EmailPurpose } from '../generated/prisma/client.js';
import type { AccessSettings } from './http.js';
import { address, date, empty, reject, role, strict, uuid } from './http.js';
import { equalProof, fingerprint } from './keys.js';
import {
  boundToSession, cookieName, currentSession, issueCode, lockMember, mailbox, openSession, record,
  serialize, sessionLifetime, verifyCode, withinLimit,
} from './repository.js';

const token = Type.String({ minLength: 1, maxLength: 128 });
const identity = Type.Object({
  household: Type.String(),
  member: Type.Object({ id: uuid, email: address, role }),
  session: Type.Object({ id: uuid, expiresAt: date }),
});
const state = Type.Object({
  phase: Type.Union([Type.Literal('setup'), Type.Literal('login'), Type.Literal('signed-in')]),
  identity: Type.Union([identity, Type.Null()]),
  setupAvailable: Type.Boolean(),
  mailAvailable: Type.Boolean(),
  serverTime: date,
});
const codeResponse = Type.Object({ challenge: uuid });
const codeRequest = Type.Object({ email: address }, strict);
const codeVerification = {
  challenge: uuid,
  code: Type.String({ pattern: '^\\d{8}$' }),
};
const login = Type.Object({ email: address, ...codeVerification }, strict);
const bootstrapRequest = Type.Object({ email: address, token }, strict);
const bootstrap = Type.Object({
  email: address,
  token,
  name: Type.String({ minLength: 1, maxLength: 80 }),
  ...codeVerification,
}, strict);
const sessionSummary = Type.Object({
  id: uuid, issuedAt: date, expiresAt: date, current: Type.Boolean(),
});

export function signInRoutes(app: FastifyInstance, settings: AccessSettings) {
  const { db, origin, codeKey, bootstrapToken, mail, mailFailure } = settings;
  const secure = origin.startsWith('https:');
  const cookie = cookieName(secure);
  const cookieOptions = { httpOnly: true, secure, sameSite: 'strict' as const, path: '/' };
  const expected = bootstrapToken && fingerprint(bootstrapToken);
  const tokenMatches = (value: string) => !!expected && equalProof(expected, fingerprint(value.trim().toLowerCase()));

  async function allow(request: FastifyRequest, reply: FastifyReply, purpose: EmailPurpose, recipient: string,
    stage: 'issue' | 'verify') {
    const action = `${purpose}:${stage}`;
    const issue = stage === 'issue';
    const allowed = await withinLimit(db, codeKey, `ip:${request.ip}`, action, issue ? 30 : 100)
      && await withinLimit(db, codeKey, `mail:${recipient}`, action, issue ? 3 : 15);
    if (!allowed) reject(reply.header('Retry-After', '600'), 429, 'rate_limited');
    return allowed;
  }

  function send(recipient: string, challenge: Awaited<ReturnType<typeof issueCode>>, requestId: string) {
    // Reply with the challenge ID without holding the request open on an external relay.
    if (!mail) return;
    void mail(recipient, challenge.code).catch(async () => {
      mailFailure(requestId);
      await db.emailCode.deleteMany({ where: { id: challenge.id } });
    }).catch(() => mailFailure(requestId));
  }

  app.get('/access', { schema: { response: { 200: state } } }, async request => {
    const session = await currentSession(db, request, cookie);
    if (session) {
      const { id, email, role, household } = session.member;
      return {
        phase: 'signed-in',
        identity: { household: household.name, member: { id, email, role }, session: { id: session.id, expiresAt: session.expiresAt } },
        setupAvailable: false, mailAvailable: !!mail, serverTime: new Date(),
      };
    }
    const household = await db.household.findUnique({ where: { id: 1 }, select: { id: true } });
    return {
      phase: household ? 'login' : 'setup',
      identity: null, setupAvailable: !!expected && !!mail, mailAvailable: !!mail, serverTime: new Date(),
    };
  });

  app.post<{ Body: Static<typeof bootstrapRequest> }>('/bootstrap/code', {
    schema: { body: bootstrapRequest, response: { 202: codeResponse } },
  }, async (request, reply) => {
    const recipient = mailbox(request.body.email);
    if (!(await allow(request, reply, 'BOOTSTRAP', recipient, 'issue'))) return;
    const result = await db.$transaction(async tx => {
      await serialize(tx, 'bootstrap');
      if (await tx.household.findUnique({ where: { id: 1 } })) return { status: 409, error: 'setup_complete' };
      if (!tokenMatches(request.body.token)) return { status: 403, error: 'setup_token' };
      if (!mail) return { status: 503, error: 'mail_off' };
      return { challenge: await issueCode(tx, codeKey, 'BOOTSTRAP', recipient) };
    });
    if (!result.challenge) return reject(reply, result.status, result.error);
    send(recipient, result.challenge, request.id);
    return reply.code(202).send({ challenge: result.challenge.id });
  });

  app.post<{ Body: Static<typeof bootstrap> }>('/bootstrap/complete', {
    schema: { body: bootstrap, response: { 204: empty } },
  }, async (request, reply) => {
    const { email, token, name, challenge, code } = request.body;
    const recipient = mailbox(email);
    if (!name.trim()) return reject(reply, 400, 'invalid_input');
    if (!(await allow(request, reply, 'BOOTSTRAP', recipient, 'verify'))) return;
    const result = await db.$transaction(async tx => {
      await serialize(tx, 'bootstrap');
      if (await tx.household.findUnique({ where: { id: 1 } })) return { status: 409, error: 'setup_complete' };
      if (!tokenMatches(token)) return { status: 403, error: 'setup_token' };
      if (!await verifyCode(tx, codeKey, 'BOOTSTRAP', recipient, challenge, code)) return { status: 401, error: 'invalid_code' };

      const household = await tx.household.create({
        data: { name: name.trim(), members: { create: { email: recipient, role: 'ADMIN' } } },
        select: { id: true, members: { select: { id: true } } },
      });
      const now = new Date();
      await tx.budget.create({ data: {
        id: 1, householdId: household.id,
        startMonth: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      } });
      const [admin] = household.members;
      await record(tx, request.id, admin.id, 'household.created', String(household.id));
      return { session: await openSession(tx, admin.id, request.id) };
    });
    if (result.error !== undefined) return reject(reply, result.status, result.error);
    return reply.setCookie(cookie, result.session, { ...cookieOptions, maxAge: sessionLifetime }).code(204).send();
  });

  app.post<{ Body: Static<typeof codeRequest> }>('/login/code', {
    schema: { body: codeRequest, response: { 202: codeResponse } },
  }, async (request, reply) => {
    const recipient = mailbox(request.body.email);
    if (!(await allow(request, reply, 'LOGIN', recipient, 'issue'))) return;
    if (!mail) return reject(reply, 503, 'mail_off');
    const challenge = await db.$transaction(async tx => {
      const id = await lockMember(tx, 'email', recipient);
      if (id && await tx.member.findUnique({ where: { id, enabled: true }, select: { id: true } })) {
        return issueCode(tx, codeKey, 'LOGIN', recipient);
      }
    });
    if (challenge) send(recipient, challenge, request.id);
    return reply.code(202).send({ challenge: challenge?.id ?? randomUUID() });
  });

  app.post<{ Body: Static<typeof login> }>('/login/verify', {
    schema: { body: login, response: { 204: empty } },
  }, async (request, reply) => {
    const recipient = mailbox(request.body.email);
    if (!(await allow(request, reply, 'LOGIN', recipient, 'verify'))) return;
    const session = await db.$transaction(async tx => {
      const id = await lockMember(tx, 'email', recipient);
      if (!id || !await tx.member.findUnique({ where: { id, enabled: true }, select: { id: true } })) return;
      if (await verifyCode(tx, codeKey, 'LOGIN', recipient, request.body.challenge, request.body.code)) {
        return openSession(tx, id, request.id);
      }
    });
    if (!session) return reject(reply, 401, 'invalid_code');
    return reply.setCookie(cookie, session, { ...cookieOptions, maxAge: sessionLifetime }).code(204).send();
  });

  app.get('/sessions', { schema: { response: { 200: Type.Array(sessionSummary) } } }, async (request, reply) => {
    const session = await currentSession(db, request, cookie);
    if (!session) return reject(reply, 401, 'sign_in');
    const sessions = await db.loginSession.findMany({
      where: { memberId: session.member.id, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true, issuedAt: true, expiresAt: true },
      orderBy: { issuedAt: 'desc' },
    });
    return sessions.map(item => ({ ...item, current: item.id === session.id }));
  });

  const sessionParams = Type.Object({ id: uuid });
  app.delete<{ Params: Static<typeof sessionParams> }>('/sessions/:id', {
    schema: { params: sessionParams, response: { 204: empty } },
  }, async (request, reply) => {
    const caller = await currentSession(db, request, cookie);
    if (!caller) return reject(reply, 401, 'sign_in');
    if (!boundToSession(request, caller.id)) return reject(reply, 409, 'session_mismatch');
    const id = request.params.id.toLowerCase();
    const authorized = await db.$transaction(async tx => {
      await lockMember(tx, 'id', caller.member.id);
      const session = await currentSession(tx, request, cookie);
      if (!session) return false;
      const { count } = await tx.loginSession.updateMany({
        where: { id, memberId: session.member.id, revokedAt: null, expiresAt: { gt: new Date() } },
        data: { revokedAt: new Date() },
      });
      if (count) await record(tx, request.id, session.member.id, 'session.revoked', id);
      return true;
    });
    if (!authorized) return reject(reply, 401, 'sign_in');
    if (id === caller.id) reply.clearCookie(cookie, cookieOptions);
    return reply.code(204).send();
  });
}
