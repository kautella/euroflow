import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { lockMember, record } from '../access/repository.js';
import { ledgerCookie, authorize, bind, Problem, read, strict, write } from '../ledger/http.js';
import type { LedgerSettings } from '../ledger/http.js';
import { audit, lockAccount, parseDay } from '../ledger/shared.js';
import { enableBanking, mockBankProvider } from './provider.js';
import type { BankProvider, Institution, RemoteTransaction } from './provider.js';

type BankSettings = LedgerSettings & { provider?: BankProvider };
async function lockConnection(tx: Prisma.TransactionClient, id: string, householdId: number) {
  await tx.$queryRaw`SELECT id FROM "BankConnection" WHERE id = ${id}::uuid AND "householdId" = ${householdId} FOR UPDATE`;
}
const config = Type.Object({ applicationId: Type.String({ minLength: 1, maxLength: 200 }), privateKey: Type.String({ minLength: 100, maxLength: 12000 }) }, strict);
const authStart = Type.Object({ name: Type.String({ minLength: 1, maxLength: 120 }), country: Type.String({ minLength: 2, maxLength: 2 }), connectionId: Type.Optional(Type.String({ format: 'uuid' })) }, strict);
const mapping = Type.Object({ connectionId: Type.String({ format: 'uuid' }), providerAccountUid: Type.String({ minLength: 1, maxLength: 160 }), accountId: Type.Union([Type.String({ format: 'uuid' }), Type.Null()]) }, strict);
const connectionParams = Type.Object({ id: Type.String({ format: 'uuid' }) }, strict);
const reviewParams = Type.Object({ id: Type.String({ format: 'uuid' }) }, strict);
const continueBody = Type.Object({ token: Type.String({ minLength: 40, maxLength: 64 }) }, strict);
function cents(amount: string) {
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(amount)) return null;
  const negative = amount.startsWith('-'); const [whole, fraction = ''] = (negative ? amount.slice(1) : amount).split('.');
  const value = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) return null;
  return negative ? -value : value;
}
function identity(tx: RemoteTransaction, stableAccount: string, ordinal: number) {
  return tx.transaction_id || tx.entry_reference || `${createHash('sha256').update(JSON.stringify([stableAccount, tx.booking_date ?? tx.value_date, tx.transaction_amount?.amount, tx.transaction_amount?.currency, tx.credit_debit_indicator, tx.remittance_information ?? []])).digest('hex')}:${ordinal}`;
}
function maxConsentDate(institution: Institution) {
  const seconds = Number(institution.maximum_consent_validity);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Problem(503, 'institution_consent_limit_missing');
  return new Date(Date.now() + Math.min(seconds, 90 * 86400) * 1000).toISOString();
}
function stableAccountIdentity(account: { identification_hash: string }) {
  if (typeof account.identification_hash !== 'string' || !account.identification_hash.trim()) {
    throw new Problem(502, 'provider_account_identity_missing');
  }
  return account.identification_hash.trim();
}
async function configured(settings: BankSettings, db: Parameters<NonNullable<LedgerSettings['secrets']>['read']>[0]) {
  if (settings.provider) return settings.provider;
  if (process.env.EUROFLOW_BANK_MODE === 'mock') return mockBankProvider();
  if (!settings.secrets) throw new Error('Bank secret storage unavailable');
  const [appId, key] = await Promise.all([settings.secrets.read(db, 'enablebanking.application_id'), settings.secrets.read(db, 'enablebanking.private_key')]);
  if (!appId || !key) throw new Error('Enable Banking credentials are not configured');
  return enableBanking(appId, key);
}

export function bankRoutes(app: FastifyInstance, settings: LedgerSettings) {
  const bank = settings as BankSettings;
  let syncTimer: ReturnType<typeof setInterval> | undefined;
  let syncing = false;
  app.addHook('onReady', async () => {
    syncTimer = setInterval(() => {
      if (syncing) return;
      syncing = true;
      void (async () => {
        const connections = await settings.db.bankConnection.findMany({ where: { status: 'ACTIVE', consentUntil: { gt: new Date() }, nextSyncAt: { lte: new Date() }, accounts: { some: { accountId: { not: null } } } }, select: { id: true, householdId: true }, take: 10, orderBy: { nextSyncAt: 'asc' } });
        for (const connection of connections) {
          const admin = await settings.db.member.findFirst({ where: { householdId: connection.householdId, role: 'ADMIN', enabled: true }, select: { id: true } });
          if (!admin) {
            await settings.db.bankConnection.updateMany({ where: { id: connection.id, householdId: connection.householdId }, data: { nextSyncAt: new Date(Date.now() + 15 * 60_000), lastSyncStatus: 'FAILED', lastSyncError: 'ADMIN_UNAVAILABLE' } });
            continue;
          }
          try {
            const snapshot = await fetchSyncSnapshot(bank, settings.db, connection.id, connection.householdId);
            await settings.db.$transaction(tx => commitSync(tx, snapshot, connection.householdId, admin.id, randomUUID()));
          } catch {
            await settings.db.bankConnection.updateMany({ where: { id: connection.id, householdId: connection.householdId }, data: { lastSyncAt: new Date(), nextSyncAt: new Date(Date.now() + 15 * 60_000), lastSyncStatus: 'FAILED', lastSyncError: 'SYNC_FAILED' } });
          }
        }
      })().catch(() => undefined).finally(() => { syncing = false; });
    }, 15 * 60_000).unref();
  });
  app.addHook('onClose', async () => { if (syncTimer) clearInterval(syncTimer); });
  app.get('/banks', async (request, reply) => read(settings, request, reply, async (db, auth) => {
    await db.bankConnection.updateMany({ where: { householdId: auth.householdId, status: 'ACTIVE', consentUntil: { lte: new Date() } }, data: { status: 'RENEWAL_REQUIRED' } });
    const connections = await db.bankConnection.findMany({ where: { householdId: auth.householdId }, include: { accounts: { select: {
      providerAccountUid: true, displayName: true, currency: true, accountId: true,
      account: { select: { id: true, name: true, currency: true } },
    } } }, orderBy: { createdAt: 'desc' } });
    return { configured: Boolean(await db.householdSecret.findUnique({ where: { name: 'enablebanking.application_id' } })) || process.env.EUROFLOW_BANK_MODE === 'mock', connections: connections.map(connection => ({ id: connection.id, institution: connection.institution, countryCode: connection.countryCode, consentUntil: connection.consentUntil, status: connection.status, lastSyncAt: connection.lastSyncAt, lastSyncStatus: connection.lastSyncStatus, lastSyncError: connection.lastSyncError, accounts: connection.accounts })) };
  }));
  app.put<{ Body: Static<typeof config> }>('/banks/configuration', { schema: { body: config } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    if (!bank.secrets) throw new Problem(503, 'secret_storage_unavailable');
    await bank.secrets.set(tx, 'enablebanking.application_id', request.body.applicationId.trim(), auth.memberId, request.id);
    await bank.secrets.set(tx, 'enablebanking.private_key', request.body.privateKey.trim(), auth.memberId, request.id);
    return { status: 204 };
  }));
  app.get('/banks/aspsps', async (request, reply) => read(settings, request, reply, async db => {
    const provider = await configured(bank, db as never);
    return provider.institutions();
  }));
  app.post<{ Body: Static<typeof authStart> }>('/banks/connect', { schema: { body: authStart } }, async (request, reply) => {
    try {
      const auth = await authorize(settings.db, request, ledgerCookie(settings.origin), true); bind(request, auth);
      const state = randomBytes(32).toString('base64url');
      if (request.body.connectionId && !await settings.db.bankConnection.findFirst({ where: { id: request.body.connectionId, householdId: auth.householdId } })) throw new Problem(404, 'connection_missing');
      await settings.db.bankConsentState.create({ data: { state, memberId: auth.memberId, sessionId: auth.sessionId, renewalConnectionId: request.body.connectionId, aspspName: request.body.name, country: request.body.country.toUpperCase(), expiresAt: new Date(Date.now() + 10 * 60_000) } });
      const provider = await configured(bank, settings.db as never);
      const institution = (await provider.institutions()).find(item => item.name === request.body.name && item.country.toUpperCase() === request.body.country.toUpperCase());
      if (!institution) throw new Problem(400, 'institution_unavailable');
      const redirect = await provider.startAuth(request.body.name, request.body.country.toUpperCase(), `${settings.origin}/api/banks/callback`, state, maxConsentDate(institution));
      return reply.send({ redirect });
    } catch (error) {
      return reply.code(error instanceof Problem ? error.status : 503)
        .send({ error: error instanceof Problem ? error.reason : 'bank_unavailable' });
    }
  });
  app.get('/banks/callback', async (request, reply) => {
    const query = request.query as { state?: string; code?: string };
    if (!query.state || !query.code) return reply.redirect('/#/banks?connection=failed');
    try {
      const state = await settings.db.bankConsentState.findUnique({ where: { state: query.state } });
      if (!state || state.expiresAt <= new Date() || state.consumedAt) throw new Problem(400, 'consent_state_invalid');
      const token = randomBytes(32).toString('base64url');
      const saved = await settings.db.bankConsentState.updateMany({ where: { state: state.state, consumedAt: null, expiresAt: { gt: new Date() }, continuationToken: null }, data: { continuationToken: token, providerCode: query.code } });
      if (!saved.count) throw new Problem(409, 'consent_state_used');
      return reply.redirect(`/#/banks?consent=${encodeURIComponent(token)}`);
    } catch { return reply.redirect('/#/banks?connection=failed'); }
  });
  app.post<{ Body: Static<typeof continueBody> }>('/banks/continue', { schema: { body: continueBody } }, async (request, reply) => {
    try {
      const auth = await authorize(settings.db, request, ledgerCookie(settings.origin), true); bind(request, auth);
      const state = await settings.db.bankConsentState.findFirst({ where: { continuationToken: request.body.token, memberId: auth.memberId, sessionId: auth.sessionId, expiresAt: { gt: new Date() }, consumedAt: null } });
      if (!state?.providerCode) throw new Problem(400, 'consent_state_invalid');
      const claimed = await settings.db.bankConsentState.updateMany({ where: { state: state.state, continuationToken: request.body.token, memberId: auth.memberId, sessionId: auth.sessionId, expiresAt: { gt: new Date() }, consumedAt: null }, data: { consumedAt: new Date(), continuationToken: null, providerCode: null } });
      if (!claimed.count) throw new Problem(409, 'consent_state_used');
      const result = await (await configured(bank, settings.db as never)).exchange(state.providerCode);
      const connectionId = await settings.db.$transaction(async tx => {
        await lockMember(tx, 'id', auth.memberId);
        const current = await authorize(tx, request, ledgerCookie(settings.origin), true);
        bind(request, current);
        const data = { institution: result.institution, countryCode: state.country, consentUntil: new Date(result.validUntil) };
        const accounts = result.accounts.map(account => ({
          providerAccountUid: account.uid, identificationHash: stableAccountIdentity(account),
          displayName: account.name || account.uid, currency: account.currency.toUpperCase(),
        }));
        let connection;
        if (state.renewalConnectionId) {
          const where = { id: state.renewalConnectionId, householdId: current.householdId };
          const updated = await tx.bankConnection.updateMany({ where, data: { ...data, status: 'ACTIVE', nextSyncAt: new Date() } });
          if (!updated.count) throw new Problem(404, 'connection_missing');
          connection = where;
          await tx.bankAccountMap.deleteMany({ where: {
            connectionId: connection.id, identificationHash: { notIn: accounts.map(account => account.identificationHash) },
          } });
          for (const account of accounts) {
            const prior = await tx.bankAccountMap.findFirst({ where: { connectionId: connection.id, identificationHash: account.identificationHash } });
            if (prior) await tx.bankAccountMap.update({ where: { id: prior.id }, data: {
              ...account, syncCursor: null, syncFrom: null, syncTo: null,
              ...(prior.currency !== account.currency && { accountId: null }),
            } });
            else await tx.bankAccountMap.create({ data: { ...account, connectionId: connection.id } });
          }
        } else {
          connection = await tx.bankConnection.create({ data: {
            ...data, householdId: current.householdId, status: 'ACTIVE', accounts: { create: accounts },
          } });
        }
        await record(tx, request.id, current.memberId, 'bank.connection.created', connection.id);
        return connection.id;
      });
      return reply.send({ connected: true, connectionId });
    } catch (error) { return reply.code(error instanceof Problem ? error.status : 503).send({ error: error instanceof Problem ? error.reason : 'bank_unavailable' }); }
  });
  app.post<{ Body: Static<typeof mapping> }>('/banks/accounts/map', { schema: { body: mapping } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const { connectionId, providerAccountUid, accountId } = request.body;
    await lockConnection(tx, connectionId, auth.householdId);
    const remote = await tx.bankAccountMap.findFirst({ where: { connectionId, providerAccountUid, connection: { householdId: auth.householdId } } });
    if (!remote) throw new Problem(404, 'provider_account_missing');
    if (accountId === null) {
      await tx.bankAccountMap.update({ where: { id: remote.id }, data: { accountId: null } });
      await record(tx, request.id, auth.memberId, 'bank.account.mapped', remote.id, { accountId: null });
      return { status: 200, body: { mapped: false } };
    }
    const account = await lockAccount(tx, auth.householdId, accountId);
    if (account.currency !== remote.currency) throw new Problem(409, 'account_currency_mismatch');
    const conflict = await tx.bankAccountMap.findFirst({ where: { accountId, id: { not: remote.id } } });
    if (conflict) throw new Problem(409, 'account_already_mapped');
    await tx.bankAccountMap.update({ where: { id: remote.id }, data: { accountId } });
    await record(tx, request.id, auth.memberId, 'bank.account.mapped', remote.id);
    return { status: 200, body: { mapped: true } };
  }));
  app.post<{ Params: Static<typeof connectionParams> }>('/banks/:id/sync', { schema: { params: connectionParams } }, async (request, reply) => {
    try {
      const auth = await authorize(settings.db, request, ledgerCookie(settings.origin), true); bind(request, auth);
      const snapshot = await fetchSyncSnapshot(bank, settings.db, request.params.id, auth.householdId);
      return write(settings, request, reply, true, async (tx, current) => ({ status: 200, body: await commitSync(tx, snapshot, current.householdId, current.memberId, request.id) }));
    } catch (error) {
      return reply.code(error instanceof Problem ? error.status : 503).send({ error: error instanceof Problem ? error.reason : 'bank_provider_unavailable' });
    }
  });
  app.get('/banks/imports', async (request, reply) => read(settings, request, reply, async (db, auth) => {
    const query = request.query as { offset?: string; review?: string };
    const offset = Math.max(0, Math.min(1_000_000, Number(query.offset) || 0));
    const reviewOnly = query.review === 'needed';
    const where = { connection: { householdId: auth.householdId }, ...(reviewOnly ? { status: { in: ['IMPORTED', 'NEEDS_REVIEW'] } } : {}) };
    const [items, total] = await Promise.all([
      db.bankImport.findMany({ where, include: { connection: { select: { institution: true } }, transaction: { select: { id: true, accountId: true, date: true, amountCents: true } } }, orderBy: [{ status: 'desc' }, { firstSeenAt: 'desc' }], skip: offset, take: 50 }),
      db.bankImport.count({ where }),
    ]);
    return { items, offset, total, hasMore: offset + items.length < total };
  }));
  app.post<{ Params: Static<typeof reviewParams> }>('/banks/imports/:id/review', { schema: { params: reviewParams } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const result = await tx.bankImport.updateMany({ where: { id: request.params.id, connection: { householdId: auth.householdId }, status: { in: ['IMPORTED', 'NEEDS_REVIEW'] } }, data: { status: 'REVIEWED', reviewedAt: new Date() } });
    if (!result.count) throw new Problem(404, 'import_missing');
    await record(tx, request.id, auth.memberId, 'bank.import.reviewed', request.params.id);
    return { status: 200, body: { reviewed: true } };
  }));
}

type SyncSnapshot = { connectionId: string; householdId: number; pages: { mapId: string; providerAccountUid: string; identificationHash: string; accountId: string; currency: string; from: Date; to: Date; items: RemoteTransaction[]; continuationKey: string | null }[] };
async function fetchSyncSnapshot(bank: BankSettings, db: PrismaClient, connectionId: string, householdId: number): Promise<SyncSnapshot> {
  const connection = await db.bankConnection.findFirst({ where: { id: connectionId, householdId }, include: { accounts: { where: { accountId: { not: null } }, orderBy: { id: 'asc' } } } });
  if (!connection) throw new Problem(404, 'connection_missing');
  if (connection.consentUntil <= new Date()) throw new Problem(409, 'consent_expired');
  if (!connection.accounts.length) throw new Problem(409, 'account_mapping_required');
  const provider = await configured(bank, db as never); const pages: SyncSnapshot['pages'] = [];
  for (const map of connection.accounts) {
    const from = map.syncFrom ?? new Date(Date.now() - 90 * 86400_000);
    const to = map.syncTo ?? new Date();
    const result = await provider.transactions(map.providerAccountUid, from.toISOString().slice(0, 10), to.toISOString().slice(0, 10), map.syncCursor);
    pages.push({ mapId: map.id, providerAccountUid: map.providerAccountUid, identificationHash: map.identificationHash, accountId: map.accountId!, currency: map.currency, from, to, ...result });
  }
  return { connectionId, householdId, pages };
}
async function commitSync(tx: Prisma.TransactionClient, snapshot: SyncSnapshot, householdId: number, actorId: string, requestId: string) {
  await lockConnection(tx, snapshot.connectionId, householdId);
  const connection = await tx.bankConnection.findFirst({ where: { id: snapshot.connectionId, householdId } });
  if (!connection) throw new Problem(404, 'connection_missing');
  if (connection.consentUntil <= new Date() || connection.status !== 'ACTIVE') throw new Problem(409, 'consent_expired');
  let imported = 0; let review = 0;
  for (const page of snapshot.pages) {
    const map = await tx.bankAccountMap.findFirst({ where: { id: page.mapId, connectionId: connection.id, accountId: page.accountId, identificationHash: page.identificationHash } });
    if (!map || map.providerAccountUid !== page.providerAccountUid) throw new Problem(409, 'account_mapping_changed');
    const account = await lockAccount(tx, householdId, map.accountId!);
    const seen = new Map<string, number>();
    for (const item of page.items) {
      if (item.status && !['BOOK', 'BOOKED'].includes(item.status)) continue;
      const signature = JSON.stringify([item.booking_date ?? item.value_date, item.transaction_amount?.amount, item.transaction_amount?.currency, item.credit_debit_indicator, item.remittance_information ?? []]);
      const ordinal = seen.get(signature) ?? 0; seen.set(signature, ordinal + 1);
      const stableReference = Boolean(item.transaction_id || item.entry_reference);
      const providerId = identity(item, map.identificationHash, ordinal);
      if (await tx.bankImport.findFirst({ where: { identificationHash: map.identificationHash, providerTransactionId: providerId } })) continue;
      const amount = cents(item.transaction_amount?.amount ?? ''); const dateText = item.booking_date ?? item.value_date ?? ''; const currency = item.transaction_amount?.currency?.toUpperCase() ?? '';
      let issue: string | null = stableReference ? null : 'AMBIGUOUS_IDENTITY'; let date: Date | null = null;
      try { date = parseDay(dateText); } catch { issue = 'INVALID_DATE'; }
      if (amount === null) issue = 'INVALID_AMOUNT';
      const directionValid = ['CRDT', 'DBIT'].includes(item.credit_debit_indicator);
      if (!directionValid) issue = 'INVALID_DIRECTION';
      if (currency !== map.currency) issue = 'CURRENCY_MISMATCH';
      if (!issue && date) {
        const locked = await tx.reconciliation.findFirst({ where: { accountId: account.id, status: 'LOCKED', statementDate: { gte: date } } });
        if (locked) issue = 'LOCKED_STATEMENT';
      }
      const description = (item.remittance_information ?? []).join(' ').trim().slice(0, 500) || 'Bank transaction';
      const magnitude = amount === null ? null : Math.abs(amount);
      const signedAmount = magnitude === null || !directionValid ? null : magnitude * (item.credit_debit_indicator === 'DBIT' ? -1 : 1);
      const importedRow = await tx.bankImport.create({ data: { connectionId: connection.id, providerAccountUid: map.providerAccountUid, identificationHash: map.identificationHash, providerTransactionId: providerId, sourceDate: date, sourceDateRaw: dateText.slice(0, 80), amountCents: magnitude, signedAmountCents: signedAmount, sourceAmount: (item.transaction_amount?.amount ?? '').slice(0, 80), currency: issue ? null : currency, sourceCurrency: (item.transaction_amount?.currency ?? '').slice(0, 16), description, status: issue ? 'NEEDS_REVIEW' : 'IMPORTED', issue } });
      if (issue) { review++; continue; }
      const rule = await tx.aiCategoryRule.findFirst({ where: { householdId, matchMemo: description } });
      const entry = await tx.transaction.create({ data: { householdId, accountId: account.id, date: date!, amountCents: signedAmount!, currency,
        categoryId: rule?.categoryId ?? null, memo: description, cleared: false, createdBy: actorId } });
      await tx.bankImport.update({ where: { id: importedRow.id }, data: { transactionId: entry.id } });
      await audit(tx, requestId, actorId, 'transaction.created', entry.id,
        rule ? { categoryRuleId: rule.id, categoryId: rule.categoryId, appliesTo: 'future_transaction' } : undefined);
      imported++;
    }
  }
  const incomplete = snapshot.pages.some(page => page.continuationKey !== null);
  for (const page of snapshot.pages) await tx.bankAccountMap.update({ where: { id: page.mapId }, data: { syncCursor: page.continuationKey, syncFrom: page.continuationKey ? page.from : null, syncTo: page.continuationKey ? page.to : null } });
  await tx.bankConnection.update({ where: { id: connection.id }, data: { lastSyncAt: new Date(), nextSyncAt: new Date(Date.now() + (incomplete ? 60_000 : 15 * 60_000)), lastSyncStatus: incomplete ? 'INCOMPLETE' : 'SUCCESS', lastSyncError: incomplete ? 'MORE_PAGES_PENDING' : null } });
  await record(tx, requestId, actorId, 'bank.sync.completed', connection.id, { imported, review, incomplete });
  return { imported, needsReview: review, incomplete };
}
