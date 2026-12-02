import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { EmailPurpose, Prisma } from '../generated/prisma/client.js';
import { equalProof, fingerprint, prove } from './keys.js';

export const sessionLifetime = 7 * 86400;
const windowMs = 10 * 60_000;

type DB = Prisma.TransactionClient;
type Event = 'household.created' | 'member.added' | 'member.role_changed' | 'member.disabled'
  | 'member.enabled' | 'session.opened' | 'session.revoked' | 'secret.set' | 'secret.deleted'
  | 'account.created' | 'account.updated' | 'account.deleted'
  | 'payee.created' | 'payee.updated' | 'payee.deleted'
  | 'transaction.created' | 'transaction.updated' | 'transaction.deleted'
  | 'transfer.created' | 'transfer.updated' | 'transfer.deleted'
  | 'reconciliation.locked' | 'reconciliation.reopened' | 'ledger.adjustment';

export type AuditEvent = Event | 'budget.group.created' | 'budget.group.updated'
  | 'budget.category.created' | 'budget.category.updated' | 'budget.assignment.updated'
  | 'budget.transaction.categorized' | 'recurring.created' | 'bank.connection.created'
  | 'ai.configured' | 'ai.disabled' | 'ai.requested' | 'ai.proposal.created' | 'ai.proposal.accepted'
  | 'ai.proposal.rejected' | 'ai.rule.created' | 'ai.rule.updated' | 'ai.rule.deleted'
  | 'recurring.deleted'
  | 'bank.account.mapped' | 'bank.sync.completed' | 'bank.import.reviewed';

export function record(db: DB, requestId: string, actorId: string, event: AuditEvent, target: string,
  details?: Prisma.InputJsonValue) {
  return db.auditEntry.create({ data: { requestId, actorId, event, target, ...(details ? { details } : {}) } });
}

export async function serialize(db: DB, purpose: 'bootstrap' | 'member-management') {
  // Transaction-scoped PostgreSQL locks, separate namespaces for bootstrap and member changes.
  const key = purpose === 'bootstrap' ? 1 : 2;
  await db.$queryRaw`SELECT pg_advisory_xact_lock(834793, ${key}::int)::text`;
}

export async function lockMember(db: DB, field: 'id' | 'email', value: string) {
  const members = field === 'id'
    ? await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Member" WHERE "id" = ${value}::uuid FOR UPDATE`
    : await db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Member" WHERE "email" = ${value} FOR UPDATE`;
  return members[0]?.id;
}

export function mailbox(address: string) {
  const at = address.lastIndexOf('@');
  return address.slice(0, at + 1) + address.slice(at + 1).toLowerCase();
}

export async function withinLimit(db: DB, key: Buffer, subject: string, action: string, max: number) {
  const window = Math.floor(Date.now() / windowMs);
  const scope = prove(key, 'rate', subject, action, String(window));
  const rows = await db.$queryRaw<{ key: string }[]>`
    INSERT INTO "AuthWindow" ("key", "attempts", "endsAt")
    VALUES (${scope}, 1, ${new Date((window + 1) * windowMs)})
    ON CONFLICT ("key") DO UPDATE SET "attempts" = "AuthWindow"."attempts" + 1
    WHERE "AuthWindow"."attempts" < ${max}
    RETURNING "key"`;
  return rows.length === 1;
}

// Call issuance and consumption under the bootstrap lock or the recipient's member row lock.
export async function issueCode(db: DB, key: Buffer, purpose: EmailPurpose, address: string) {
  const id = randomUUID();
  const code = String(randomInt(100_000_000)).padStart(8, '0');
  const data = {
    id,
    proof: prove(key, purpose, address, id, code),
    failures: 0,
    expiresAt: new Date(Date.now() + windowMs),
  };
  await db.emailCode.upsert({
    where: { purpose_address: { purpose, address } },
    create: { address, purpose, ...data },
    update: data,
  });
  return { id, code };
}

export async function verifyCode(db: DB, key: Buffer, purpose: EmailPurpose, address: string, id: string, code: string) {
  const challenge = await db.emailCode.findUnique({ where: { purpose_address: { purpose, address } } });
  if (!challenge || challenge.id !== id.toLowerCase() || challenge.failures >= 5 || challenge.expiresAt <= new Date()) {
    return false;
  }
  const matches = equalProof(prove(key, purpose, address, challenge.id, code), challenge.proof);
  if (!matches) {
    await db.emailCode.updateMany({ where: { id: challenge.id }, data: { failures: { increment: 1 } } });
    return false;
  }
  return (await db.emailCode.deleteMany({ where: { id: challenge.id } })).count === 1;
}

export function cookieName(secure: boolean) {
  return secure ? '__Host-euroflow' : 'euroflow';
}

// Protected writes name the session the tab was showing when it rendered the action.
// A cookie alone cannot attribute a shared-browser change to the account that requested it.
export function boundToSession(request: FastifyRequest, sessionId: string) {
  return request.headers['x-euroflow-session'] === sessionId;
}

export function currentSession(db: DB, request: FastifyRequest, name: string) {
  const token = request.cookies[name];
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  return db.loginSession.findUnique({
    where: { fingerprint: fingerprint(token), revokedAt: null, expiresAt: { gt: new Date() }, member: { enabled: true } },
    select: {
      id: true, expiresAt: true, member: { select: { id: true, email: true, role: true, household: { select: { id: true, name: true } } } },
    },
  });
}

export async function openSession(db: DB, memberId: string, requestId: string) {
  await db.member.updateMany({ where: { id: memberId, emailVerified: false }, data: { emailVerified: true } });
  const token = randomBytes(32).toString('hex');
  const session = await db.loginSession.create({
    data: { memberId, fingerprint: fingerprint(token), expiresAt: new Date(Date.now() + sessionLifetime * 1000) },
  });
  await record(db, requestId, memberId, 'session.opened', session.id);
  return token;
}

export async function pruneAccessData(db: DB) {
  const expired = { lte: new Date() };
  await Promise.all([
    db.authWindow.deleteMany({ where: { endsAt: expired } }),
    db.emailCode.deleteMany({ where: { expiresAt: expired } }),
    db.loginSession.deleteMany({ where: { expiresAt: expired } }),
  ]);
}
