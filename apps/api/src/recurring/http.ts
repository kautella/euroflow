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
const templateParams = Type.Object({ id }, strict);
function occurrenceAt(anchor: Date, frequency: string, index: number) {
  if (frequency === 'WEEKLY') { const result = new Date(anchor); result.setUTCDate(result.getUTCDate() + 7 * index); return result; }
  const year = anchor.getUTCFullYear() + (frequency === 'YEARLY' ? index : 0);
  const month = anchor.getUTCMonth() + (frequency === 'YEARLY' ? 0 : index);
  const end = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(anchor.getUTCDate(), end)));
}
function occurrenceIndex(anchor: Date, date: Date, frequency: string) {
  if (frequency === 'WEEKLY') return Math.max(0, Math.floor((date.getTime() - anchor.getTime()) / (7 * 86400_000)));
  if (frequency === 'YEARLY') return Math.max(0, date.getUTCFullYear() - anchor.getUTCFullYear());
  return Math.max(0, (date.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + date.getUTCMonth() - anchor.getUTCMonth());
}
export function recurringRoutes(app: FastifyInstance, settings: LedgerSettings) {
  app.get('/recurring', async (request, reply) => read(settings, request, reply, async (db, auth) => {
    const templates = await db.recurringTemplate.findMany({ where: { householdId: auth.householdId, active: true }, include: { account: { select: { name: true } } }, orderBy: { nextDate: 'asc' } });
    const now = new Date(); const horizon = new Date(now); horizon.setUTCDate(horizon.getUTCDate() + 45);
    for (const template of templates) {
      let index = occurrenceIndex(template.anchorDate, template.nextDate, template.frequency);
      let date = occurrenceAt(template.anchorDate, template.frequency, index);
      const dueDates: Date[] = [];
      for (let count = 0; count < 5000 && date <= horizon; count++) {
        dueDates.push(date);
        index++;
        date = occurrenceAt(template.anchorDate, template.frequency, index);
      }
      if (dueDates.length) await db.recurringOccurrence.createMany({ data: dueDates.map(dueDate => ({ templateId: template.id, dueDate })), skipDuplicates: true });
      if (date.getTime() !== template.nextDate.getTime()) await db.recurringTemplate.update({ where: { id: template.id }, data: { nextDate: date } });
    }
    const occurrences = await db.recurringOccurrence.findMany({ where: { template: { householdId: auth.householdId }, dueDate: { lte: horizon }, status: 'DUE' }, include: { template: { include: { account: { select: { name: true } } } } }, orderBy: { dueDate: 'asc' } });
    return { templates, occurrences: occurrences.map(o => ({ id: o.id, templateId: o.templateId, dueDate: isoDay(o.dueDate), description: o.template.description, amountCents: o.template.amountCents, currency: o.template.currency, account: o.template.account.name })) };
  }));
  app.post<{ Body: Static<typeof create> }>('/recurring', { schema: { body: create } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const body = request.body; const account = await lockAccount(tx, auth.householdId, body.accountId);
    if (account.currency !== 'EUR' || body.amountCents === 0) throw new Problem(400, 'invalid_template');
    if (body.payeeId && !await tx.payee.findFirst({ where: { id: body.payeeId, householdId: auth.householdId } })) throw new Problem(404, 'payee_missing');
    if (body.categoryId && !await tx.budgetCategory.findFirst({ where: { id: body.categoryId, householdId: auth.householdId } })) throw new Problem(404, 'category_missing');
    const anchorDate = parseDay(body.nextDate);
    const template = await tx.recurringTemplate.create({ data: { ...body, nextDate: anchorDate, anchorDate, currency: account.currency, memo: body.memo?.trim() || null, createdBy: auth.memberId } });
    await record(tx, request.id, auth.memberId, 'recurring.created', template.id);
    return { status: 201, body: template };
  }));
  app.post<{ Params: Static<typeof params>; Body: Static<typeof confirm> }>('/recurring/:id/occurrences/confirm', { schema: { params, body: confirm } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const occurrence = await tx.recurringOccurrence.findFirst({ where: { templateId: request.params.id, dueDate: parseDay(request.body.dueDate), template: { householdId: auth.householdId, active: true } }, include: { template: true } });
    if (!occurrence) throw new Problem(404, 'occurrence_missing');
    const claimed = await tx.recurringOccurrence.updateMany({ where: { id: occurrence.id, status: 'DUE' }, data: { status: 'CONFIRMING' } });
    if (!claimed.count) throw new Problem(409, 'occurrence_already_confirmed');
    const account = await lockAccount(tx, auth.householdId, occurrence.template.accountId); const date = occurrence.dueDate;
    await requireOpenEntryDate(tx, account.id, date, false);
    const rule = !occurrence.template.categoryId && occurrence.template.payeeId
      ? await tx.aiCategoryRule.findFirst({ where: { householdId: auth.householdId, payeeId: occurrence.template.payeeId } })
        ?? (occurrence.template.memo ? await tx.aiCategoryRule.findFirst({ where: { householdId: auth.householdId, matchMemo: occurrence.template.memo } }) : null)
      : !occurrence.template.categoryId && occurrence.template.memo
        ? await tx.aiCategoryRule.findFirst({ where: { householdId: auth.householdId, matchMemo: occurrence.template.memo } })
        : null;
    const entry = await tx.transaction.create({ data: { householdId: auth.householdId, accountId: account.id, date, amountCents: occurrence.template.amountCents, currency: account.currency, payeeId: occurrence.template.payeeId, categoryId: occurrence.template.categoryId ?? rule?.categoryId ?? null, memo: occurrence.template.memo, cleared: false, createdBy: auth.memberId }, include: entryInclude });
    await tx.recurringOccurrence.update({ where: { id: occurrence.id }, data: { status: 'CONFIRMED', transactionId: entry.id } });
    await audit(tx, request.id, auth.memberId, 'transaction.created', entry.id,
      rule ? { categoryRuleId: rule.id, categoryId: rule.categoryId, appliesTo: 'future_transaction' } : undefined);
    return { status: 201, body: { occurrenceId: occurrence.id, transaction: entryView(entry) } };
  }));
  app.delete<{ Params: Static<typeof templateParams> }>('/recurring/:id', { schema: { params: templateParams } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const template = await tx.recurringTemplate.findFirst({ where: { id: request.params.id, householdId: auth.householdId } });
    if (!template) throw new Problem(404, 'template_missing');
    const confirmed = await tx.recurringOccurrence.count({ where: { templateId: template.id, status: 'CONFIRMED' } });
    if (confirmed) throw new Problem(409, 'template_has_confirmed_occurrences', { count: confirmed });
    await tx.recurringTemplate.delete({ where: { id: template.id } });
    await record(tx, request.id, auth.memberId, 'recurring.deleted', template.id);
    return { status: 204 };
  }));
}
