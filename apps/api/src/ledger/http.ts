import { createHash } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessSettings } from '../access/http.js';
import { boundToSession, cookieName, currentSession, lockMember } from '../access/repository.js';
import type { HouseholdRole, Prisma, PrismaClient } from '../generated/prisma/client.js';
import { Prisma as PrismaRuntime } from '../generated/prisma/client.js';
import type { SecretStore } from '../access/secrets.js';
import type { AiClient } from '../ai/provider.js';

export type LedgerSettings = Pick<AccessSettings, 'db' | 'origin'> & { secrets?: SecretStore; ai?: AiClient };
export type DB = Prisma.TransactionClient;
export type Auth = {
  memberId: string;
  role: HouseholdRole;
  householdId: number;
  sessionId: string;
};
export type Outcome = { status: number; body?: unknown };

export const strict = { additionalProperties: false };
export const id = Type.String({ format: 'uuid' });
export const version = Type.Integer({ minimum: 1, maximum: 2_147_483_647 });
export const day = Type.String({ pattern: '^(19|20)\\d\\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$' });
export const money = Type.Integer({ minimum: -2_147_483_647, maximum: 2_147_483_647 });
export const nonZeroMoney = Type.Integer({ minimum: -2_147_483_647, maximum: 2_147_483_647 });
export const positiveMoney = Type.Integer({ minimum: 1, maximum: 2_147_483_647 });
export const currency = Type.Literal('EUR');
export const name = Type.String({ minLength: 1, maxLength: 120 });
export const memo = Type.String({ maxLength: 500 });
export const accountType = Type.Union([Type.Literal('CASH'), Type.Literal('CHECKING'), Type.Literal('SAVINGS')]);

export class Problem extends Error {
  constructor(public status: number, public reason: string, public details?: Record<string, unknown>) {
    super(reason);
  }
}

export function ledgerCookie(origin: string) {
  return cookieName(origin.startsWith('https:'));
}

export async function authorize(db: DB | PrismaClient, request: FastifyRequest, cookie: string,
  admin: boolean): Promise<Auth> {
  const session = await currentSession(db, request, cookie);
  if (!session) throw new Problem(401, 'sign_in');
  if (admin && session.member.role !== 'ADMIN') throw new Problem(403, 'admin_required');
  return {
    memberId: session.member.id,
    role: session.member.role,
    householdId: session.member.household.id,
    sessionId: session.id,
  };
}

export function bind(request: FastifyRequest, auth: Auth) {
  if (!boundToSession(request, auth.sessionId)) throw new Problem(409, 'session_mismatch');
}

export function problem(reply: FastifyReply, error: unknown) {
  if (error instanceof Problem) {
    return reply.code(error.status).send({ error: error.reason, ...(error.details ?? {}) });
  }
  throw error;
}

export async function handle<T>(reply: FastifyReply, work: () => Promise<T>): Promise<T | FastifyReply> {
  try {
    return await work();
  } catch (error) {
    return problem(reply, error);
  }
}

export function idempotencyKey(request: FastifyRequest) {
  const value = request.headers['x-idempotency-key'];
  if (typeof value !== 'string' || value.length < 8 || value.length > 128 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new Problem(400, 'idempotency_key_required');
  }
  return value;
}

function lockNumber(householdId: number, key: string) {
  return createHash('sha256').update(`${householdId}:${key}`).digest().readInt32BE(0) & 0x7fffffff;
}

export function fingerprint(request: FastifyRequest) {
  return createHash('sha256')
    .update(JSON.stringify([request.method, request.url.split('?')[0], request.body ?? null]))
    .digest('hex');
}

// Every ledger write runs through one transaction that owns the idempotency
// record. A retry with the same key and body replays the recorded answer; a
// different body under the same key is a conflict rather than a second write.
export async function write(settings: LedgerSettings, request: FastifyRequest, reply: FastifyReply,
  admin: boolean, work: (tx: DB, auth: Auth) => Promise<Outcome>): Promise<FastifyReply> {
  return handle(reply, async () => {
    const key = idempotencyKey(request);
    const digest = fingerprint(request);
    const path = request.url.split('?')[0].slice(0, 512);
    const outcome = await settings.db.$transaction(async tx => {
      const cookie = ledgerCookie(settings.origin);
      const caller = await authorize(tx, request, cookie, admin);
      if (admin) bind(request, caller);
      await lockMember(tx, 'id', caller.memberId);
      const auth = await authorize(tx, request, cookie, admin);
      if (admin) bind(request, auth);
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(834795, ${lockNumber(auth.householdId, key)}::int)::text`;
      const prior = await tx.mutation.findUnique({
        where: { householdId_key: { householdId: auth.householdId, key } },
      });
      if (prior) {
        if (prior.actorId !== auth.memberId || prior.fingerprint !== digest || prior.method !== request.method) {
          throw new Problem(409, 'idempotency_conflict');
        }
        return { status: prior.status, body: prior.response ?? undefined };
      }
      const result = await work(tx, auth);
      await tx.mutation.create({
        data: {
          householdId: auth.householdId,
          key,
          actorId: auth.memberId,
          method: request.method,
          path,
          fingerprint: digest,
          status: result.status,
          response: result.body === undefined ? PrismaRuntime.JsonNull : result.body as Prisma.InputJsonValue,
        },
      });
      return result;
    });
    return reply.code(outcome.status).send(outcome.body);
  });
}

export async function read<T>(settings: LedgerSettings, request: FastifyRequest, reply: FastifyReply,
  work: (db: PrismaClient, auth: Auth) => Promise<T>): Promise<T | FastifyReply> {
  return handle(reply, async () => {
    const auth = await authorize(settings.db, request, ledgerCookie(settings.origin), false);
    return work(settings.db, auth);
  });
}
