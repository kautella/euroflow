import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { record } from '../access/repository.js';
import { day, id, money, Problem, read, strict, write } from '../ledger/http.js';
import type { LedgerSettings } from '../ledger/http.js';
import { audit, entryInclude, entryView, isoDay, lockAccount, parseDay, requireOpenEntryDate } from '../ledger/shared.js';

const create = Type.Object({ accountId: id, payeeId: Type.Optional(Type.Union([id, Type.Null()])), categoryId: Type.Optional(Type.Union([id, Type.Null()])), description: Type.String({ minLength: 1, maxLength: 120 }), amountCents: money, memo: Type.Optional(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])), frequency: Type.Union([Type.Literal('WEEKLY'), Type.Literal('MONTHLY'), Type.Literal('YEARLY')]), nextDate: day }, strict);
const params = Type.Object({ id }, strict);
const confirm = Type.Object({ dueDate: day }, strict);
function add(date: Date, frequency: string) {
  const next = new Date(date);
  if (frequency === 'WEEKLY') next.setUTCDate(next.getUTCDate() + 7);
  else if (frequency === 'YEARLY') next.setUTCFullYear(next.getUTCFullYear() + 1);
  else { const dayOfMonth = next.getUTCDate(); next.setUTCDate(1); next.setUTCMonth(next.getUTCMonth() + 1); const end = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate(); next.setUTCDate(Math.min(dayOfMonth, end)); }
  return next;
}
export function recurringRoutes(app: FastifyInstance, settings: LedgerSettings) {
  app.get('/recurring', async (request, reply) => read(settings, request, reply, async (db, auth) => {
    const templates = await db.recurringTemplate.findMany({ where: { householdId: auth.householdId, active: true }, include: { account: { select: { name: true } } }, orderBy: { nextDate: 'asc' } });
    const now = new Date(); const horizon = new Date(now); horizon.setUTCDate(horizon.getUTCDate() + 45);
    for (const template of templates) {
      let date = template.nextDate;
      for (let count = 0; count < 120 && date <= horizon; count++) {
        await db.recurringOccurrence.upsert({ where: { templateId_dueDate: { templateId: template.id, dueDate: date } }, create: { templateId: template.id, dueDate: date }, update: {} });
        date = add(date, template.frequency);
      }
    }
    const occurrences = await db.recurringOccurrence.findMany({ where: { template: { householdId: auth.householdId }, dueDate: { lte: horizon }, status: 'DUE' }, include: { template: { include: { account: { select: { name: true } } } } }, orderBy: { dueDate: 'asc' } });
    return { templates, occurrences: occurrences.map(o => ({ id: o.id, templateId: o.templateId, dueDate: isoDay(o.dueDate), description: o.template.description, amountCents: o.template.amountCents, currency: o.template.currency, account: o.template.account.name })) };
  }));
  app.post<{ Body: Static<typeof create> }>('/recurring', { schema: { body: create } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const body = request.body; const account = await lockAccount(tx, auth.householdId, body.accountId);
    if (account.currency !== 'EUR' || body.amountCents === 0) throw new Problem(400, 'invalid_template');
    if (body.payeeId && !await tx.payee.findFirst({ where: { id: body.payeeId, householdId: auth.householdId } })) throw new Problem(404, 'payee_missing');
    if (body.categoryId && !await tx.budgetCategory.findFirst({ where: { id: body.categoryId, householdId: auth.householdId } })) throw new Problem(404, 'category_missing');
    const template = await tx.recurringTemplate.create({ data: { ...body, nextDate: parseDay(body.nextDate), currency: account.currency, memo: body.memo?.trim() || null, createdBy: auth.memberId } });
    await record(tx, request.id, auth.memberId, 'recurring.created', template.id);
    return { status: 201, body: template };
  }));
  app.post<{ Params: Static<typeof params>; Body: Static<typeof confirm> }>('/recurring/:id/occurrences/confirm', { schema: { params, body: confirm } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const occurrence = await tx.recurringOccurrence.findFirst({ where: { templateId: request.params.id, dueDate: parseDay(request.body.dueDate), template: { householdId: auth.householdId, active: true } }, include: { template: true } });
    if (!occurrence) throw new Problem(404, 'occurrence_missing');
    if (occurrence.status !== 'DUE') throw new Problem(409, 'occurrence_already_confirmed');
    const account = await lockAccount(tx, auth.householdId, occurrence.template.accountId); const date = occurrence.dueDate;
    await requireOpenEntryDate(tx, account.id, date, false);
    const entry = await tx.transaction.create({ data: { householdId: auth.householdId, accountId: account.id, date, amountCents: occurrence.template.amountCents, currency: account.currency, payeeId: occurrence.template.payeeId, categoryId: occurrence.template.categoryId, memo: occurrence.template.memo, cleared: false, createdBy: auth.memberId }, include: entryInclude });
    await tx.recurringOccurrence.update({ where: { id: occurrence.id }, data: { status: 'CONFIRMED', transactionId: entry.id } });
    await audit(tx, request.id, auth.memberId, 'transaction.created', entry.id);
    return { status: 201, body: { occurrenceId: occurrence.id, transaction: entryView(entry) } };
  }));
}
