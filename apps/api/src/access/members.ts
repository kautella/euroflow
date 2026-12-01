import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Prisma } from '../generated/prisma/client.js';
import type { AccessSettings } from './http.js';
import { address, date, empty, reject, role, strict, uuid } from './http.js';
import { boundToSession, cookieName, currentSession, lockMember, mailbox, record, serialize } from './repository.js';

const fields = { id: true, email: true, role: true, enabled: true, createdAt: true } as const;
const member = Type.Object({ id: uuid, email: address, role, enabled: Type.Boolean(), emailVerified: Type.Optional(Type.Boolean()), createdAt: date });
const invite = Type.Object({ email: address, role }, strict);
const change = Type.Union([
  Type.Object({ role }, strict),
  Type.Object({ enabled: Type.Boolean() }, strict),
]);
const params = Type.Object({ id: uuid });

export function memberRoutes(app: FastifyInstance, { db, origin }: AccessSettings) {
  const cookie = cookieName(origin.startsWith('https:'));

  async function administrator(tx: Prisma.TransactionClient, request: FastifyRequest):
    Promise<{ actorId: string } | { status: number; error: string }> {
    await serialize(tx, 'member-management');
    const session = await currentSession(tx, request, cookie);
    if (!session) return { status: 401, error: 'sign_in' } as const;
    if (!boundToSession(request, session.id)) return { status: 409, error: 'session_mismatch' } as const;
    if (session.member.role !== 'ADMIN') return { status: 403, error: 'admin_required' } as const;
    return { actorId: session.member.id };
  }

  app.get('/members', { schema: { response: { 200: Type.Array(member) } } }, async (request, reply) => {
    const session = await currentSession(db, request, cookie);
    if (!session) return reject(reply, 401, 'sign_in');
    return db.member.findMany({
      where: session.member.role === 'ADMIN' ? {} : { enabled: true },
      select: { ...fields, emailVerified: session.member.role === 'ADMIN' },
      orderBy: { email: 'asc' },
    });
  });

  app.post<{ Body: Static<typeof invite> }>('/members', {
    schema: { body: invite, response: { 204: empty } },
  }, async (request, reply) => {
    const error = await db.$transaction(async tx => {
      const caller = await administrator(tx, request);
      if ('error' in caller) return caller;
      const email = mailbox(request.body.email);
      if (await tx.member.findUnique({ where: { email }, select: { id: true } })) {
        return { status: 409, error: 'member_exists' };
      }
      const { id } = await tx.member.create({ data: { email, role: request.body.role } });
      await record(tx, request.id, caller.actorId, 'member.added', id);
    });
    return error ? reject(reply, error.status, error.error) : reply.code(204).send();
  });

  app.patch<{ Params: Static<typeof params>; Body: Static<typeof change> }>('/members/:id', {
    schema: { params, body: change, response: { 204: empty } },
  }, async (request, reply) => {
    const failure = await db.$transaction(async tx => {
      const caller = await administrator(tx, request);
      if ('error' in caller) return caller;
      const id = await lockMember(tx, 'id', request.params.id);
      if (!id) return { status: 404, error: 'member_missing' };
      const target = await tx.member.findUniqueOrThrow({
        where: { id }, select: { enabled: true, role: true, email: true, emailVerified: true },
      });
      const update = request.body;
      const nextRole = 'role' in update ? update.role : target.role;
      const nextEnabled = 'enabled' in update ? update.enabled : target.enabled;
      if (nextRole === target.role && nextEnabled === target.enabled) return;
      if (target.emailVerified && target.enabled && target.role === 'ADMIN' && (!nextEnabled || nextRole !== 'ADMIN')
        && await tx.member.count({ where: { enabled: true, role: 'ADMIN', emailVerified: true } }) === 1) {
        return { status: 409, error: 'last_admin' };
      }
      await tx.member.update({ where: { id }, data: update });
      const event = 'role' in update ? 'member.role_changed' : update.enabled ? 'member.enabled' : 'member.disabled';
      await record(tx, request.id, caller.actorId, event, id);
      if (!nextEnabled && target.enabled) {
        await tx.emailCode.deleteMany({ where: { address: target.email, purpose: 'LOGIN' } });
        const now = new Date();
        const ended = await tx.loginSession.updateManyAndReturn({
          where: { memberId: id, revokedAt: null, expiresAt: { gt: now } },
          data: { revokedAt: now },
          select: { id: true },
        });
        await Promise.all(ended.map(session => record(tx, request.id, caller.actorId, 'session.revoked', session.id)));
      }
    });
    return failure ? reject(reply, failure.status, failure.error) : reply.code(204).send();
  });
}
