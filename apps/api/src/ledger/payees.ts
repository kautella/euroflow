import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { LedgerSettings } from './http.js';
import { id, name, Problem, read, strict, version, write } from './http.js';
import { audit, lockPayee, payeeView, trimmed } from './shared.js';

const create = Type.Object({ name }, strict);
const change = Type.Object({ version, name }, strict);
const remove = Type.Object({ version }, strict);
const params = Type.Object({ id }, strict);

export function payeeRoutes(app: FastifyInstance, settings: LedgerSettings) {
  app.get('/payees', async (request, reply) => read(settings, request, reply, async (db, auth) => {
    const payees = await db.payee.findMany({
      where: { householdId: auth.householdId },
      orderBy: [{ name: 'asc' }],
    });
    return payees.map(payeeView);
  }));

  app.post<{ Body: Static<typeof create> }>('/payees', {
    schema: { body: create },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const label = trimmed(request.body.name);
    const existing = await tx.payee.findFirst({
      where: { householdId: auth.householdId, name: label }, select: { id: true },
    });
    if (existing) throw new Problem(409, 'payee_exists');
    const payee = await tx.payee.create({
      data: { householdId: auth.householdId, name: label },
    });
    await audit(tx, request.id, auth.memberId, 'payee.created', payee.id);
    return { status: 201, body: payeeView(payee) };
  }));

  app.patch<{ Params: Static<typeof params>; Body: Static<typeof change> }>('/payees/:id', {
    schema: { params, body: change },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const current = await lockPayee(tx, auth.householdId, request.params.id);
    if (current.version !== request.body.version) {
      throw new Problem(409, 'stale_record', { version: current.version });
    }
    const label = trimmed(request.body.name);
    const duplicate = await tx.payee.findFirst({
      where: { householdId: auth.householdId, name: label, id: { not: current.id } }, select: { id: true },
    });
    if (duplicate) throw new Problem(409, 'payee_exists');
    const payee = await tx.payee.update({
      where: { id: current.id },
      data: { name: label, version: { increment: 1 } },
    });
    await audit(tx, request.id, auth.memberId, 'payee.updated', payee.id);
    return { status: 200, body: payeeView(payee) };
  }));

  app.delete<{ Params: Static<typeof params>; Body: Static<typeof remove> }>('/payees/:id', {
    schema: { params, body: remove },
  }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const current = await lockPayee(tx, auth.householdId, request.params.id);
    if (current.version !== request.body.version) {
      throw new Problem(409, 'stale_record', { version: current.version });
    }
    const [entries, splits] = await Promise.all([
      tx.transaction.count({ where: { payeeId: current.id } }),
      tx.transactionSplit.count({ where: { payeeId: current.id } }),
    ]);
    if (entries + splits > 0) throw new Problem(409, 'payee_in_use');
    await tx.payee.delete({ where: { id: current.id } });
    await audit(tx, request.id, auth.memberId, 'payee.deleted', current.id);
    return { status: 204 };
  }));
}
