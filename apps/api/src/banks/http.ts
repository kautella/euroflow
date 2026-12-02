import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Prisma } from '../generated/prisma/client.js';
import { record } from '../access/repository.js';
import { ledgerCookie, authorize, bind, Problem, read, strict, write } from '../ledger/http.js';
import type { LedgerSettings } from '../ledger/http.js';
import { audit, lockAccount, parseDay, requireOpenEntryDate } from '../ledger/shared.js';
import { enableBanking, mockBankProvider } from './provider.js';
import type { BankProvider, RemoteTransaction } from './provider.js';

type BankSettings = LedgerSettings & { provider?: BankProvider };
const config = Type.Object({ applicationId: Type.String({ minLength: 1, maxLength: 200 }), privateKey: Type.String({ minLength: 100, maxLength: 12000 }) }, strict);
const authStart = Type.Object({ name: Type.String({ minLength: 1, maxLength: 120 }), country: Type.String({ minLength: 2, maxLength: 2 }), connectionId: Type.Optional(Type.String({ format: 'uuid' })) }, strict);
const mapping = Type.Object({ connectionId: Type.String({ format: 'uuid' }), providerAccountUid: Type.String({ minLength: 1, maxLength: 160 }), accountId: Type.String({ format: 'uuid' }) }, strict);
const connectionParams = Type.Object({ id: Type.String({ format: 'uuid' }) }, strict);
const reviewParams = Type.Object({ id: Type.String({ format: 'uuid' }) }, strict);
function cents(amount: string) {
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(amount)) return null;
  const negative = amount.startsWith('-'); const [whole, fraction = ''] = (negative ? amount.slice(1) : amount).split('.');
  const value = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) return null;
  return negative ? -value : value;
}
function identity(tx: RemoteTransaction, accountUid: string) {
  return tx.transaction_id || tx.entry_reference || createHash('sha256').update(JSON.stringify([accountUid, tx.booking_date ?? tx.value_date, tx.transaction_amount?.amount, tx.transaction_amount?.currency, tx.credit_debit_indicator, tx.remittance_information ?? []])).digest('hex');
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
        const connections = await settings.db.bankConnection.findMany({ where: { status: 'ACTIVE', consentUntil: { gt: new Date() } }, select: { id: true, householdId: true }, take: 10, orderBy: { createdAt: 'asc' } });
        for (const connection of connections) {
          const admin = await settings.db.member.findFirst({ where: { householdId: connection.householdId, role: 'ADMIN', enabled: true }, select: { id: true } });
          if (!admin) continue;
          try {
            await settings.db.$transaction(tx => syncConnection(bank, tx, connection.id, connection.householdId, admin.id, randomUUID()));
          } catch {
            await settings.db.bankConnection.updateMany({ where: { id: connection.id, householdId: connection.householdId }, data: { lastSyncAt: new Date(), lastSyncStatus: 'FAILED', lastSyncError: 'SYNC_FAILED' } });
          }
        }
      })().catch(() => undefined).finally(() => { syncing = false; });
    }, 15 * 60_000).unref();
  });
  app.addHook('onClose', async () => { if (syncTimer) clearInterval(syncTimer); });
  app.get('/banks', async (request, reply) => read(settings, request, reply, async (db, auth) => {
    await db.bankConnection.updateMany({ where: { householdId: auth.householdId, status: 'ACTIVE', consentUntil: { lte: new Date() } }, data: { status: 'RENEWAL_REQUIRED' } });
    const connections = await db.bankConnection.findMany({ where: { householdId: auth.householdId }, include: { accounts: { include: { account: { select: { id: true, name: true, currency: true } } } }, _count: { select: { imports: { where: { status: { in: ['IMPORTED', 'NEEDS_REVIEW'] } } } } }, }, orderBy: { createdAt: 'desc' } });
    return { configured: Boolean(await db.householdSecret.findUnique({ where: { name: 'enablebanking.application_id' } })) || process.env.EUROFLOW_BANK_MODE === 'mock', connections: connections.map(connection => ({ id: connection.id, institution: connection.institution, countryCode: connection.countryCode, consentUntil: connection.consentUntil, status: connection.status, lastSyncAt: connection.lastSyncAt, lastSyncStatus: connection.lastSyncStatus, lastSyncError: connection.lastSyncError, accounts: connection.accounts })) };
  }));
  app.put<{ Body: Static<typeof config> }>('/banks/configuration', { schema: { body: config } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    if (!bank.secrets) throw new Problem(503, 'secret_storage_unavailable');
    await bank.secrets.set(tx, 'enablebanking.application_id', request.body.applicationId.trim(), auth.memberId, request.id);
    await bank.secrets.set(tx, 'enablebanking.private_key', request.body.privateKey.trim(), auth.memberId, request.id);
    return { status: 204 };
  }));
  app.get('/banks/aspsps', async (request, reply) => read(settings, request, reply, async db => {
    if (process.env.EUROFLOW_BANK_MODE === 'mock') return [{ name: 'Enable Banking Sandbox', country: 'PT' }];
    const appId = await bank.secrets?.read(db, 'enablebanking.application_id'); const key = await bank.secrets?.read(db, 'enablebanking.private_key');
    const response = await fetch('https://api.enablebanking.com/aspsps', { headers: { authorization: `Bearer ${await signEnableBanking(appId!, key!)}` } });
    if (!response.ok) throw new Problem(503, 'bank_provider_unavailable');
    return response.json();
  }));
  app.post<{ Body: Static<typeof authStart> }>('/banks/connect', { schema: { body: authStart } }, async (request, reply) => {
    try {
      const auth = await authorize(settings.db, request, ledgerCookie(settings.origin), true); bind(request, auth);
      const state = randomBytes(32).toString('base64url');
      if (request.body.connectionId && !await settings.db.bankConnection.findFirst({ where: { id: request.body.connectionId, householdId: auth.householdId } })) throw new Problem(404, 'connection_missing');
      await settings.db.bankConsentState.create({ data: { state, memberId: auth.memberId, sessionId: auth.sessionId, renewalConnectionId: request.body.connectionId, aspspName: request.body.name, country: request.body.country.toUpperCase(), expiresAt: new Date(Date.now() + 10 * 60_000) } });
      const provider = await configured(bank, settings.db as never);
      const redirect = await provider.startAuth(request.body.name, request.body.country.toUpperCase(), `${settings.origin}/api/banks/callback`, state);
      return reply.send({ redirect });
    } catch (error) { return reply.code(503).send({ error: error instanceof Error ? error.message : 'bank_unavailable' }); }
  });
  app.get('/banks/callback', async (request, reply) => {
    const query = request.query as { state?: string; code?: string };
    if (!query.state || !query.code) return reply.redirect('/#/banks?connection=failed');
    try {
      const auth = await authorize(settings.db, request, ledgerCookie(settings.origin), true);
      const state = await settings.db.bankConsentState.findUnique({ where: { state: query.state } });
      if (!state || state.expiresAt <= new Date() || state.consumedAt || state.memberId !== auth.memberId || state.sessionId !== auth.sessionId) throw new Problem(400, 'consent_state_invalid');
      const consumed = await settings.db.bankConsentState.updateMany({ where: { state: state.state, consumedAt: null, expiresAt: { gt: new Date() } }, data: { consumedAt: new Date() } });
      if (!consumed.count) throw new Problem(409, 'consent_state_used');
      const result = await (await configured(bank, settings.db as never)).exchange(query.code);
      let connectionId: string;
      if (state.renewalConnectionId) {
        const old = await settings.db.bankConnection.findFirst({ where: { id: state.renewalConnectionId, householdId: auth.householdId } });
        if (!old) throw new Problem(404, 'connection_missing');
        await settings.db.bankConnection.update({ where: { id: old.id }, data: { institution: result.institution, countryCode: state.country, consentUntil: new Date(result.validUntil), status: 'ACTIVE' } });
        const uids = result.accounts.map(a => a.uid);
        await settings.db.bankAccountMap.deleteMany({ where: { connectionId: old.id, providerAccountUid: { notIn: uids } } });
        for (const account of result.accounts) await settings.db.bankAccountMap.upsert({ where: { connectionId_providerAccountUid: { connectionId: old.id, providerAccountUid: account.uid } }, create: { connectionId: old.id, providerAccountUid: account.uid, displayName: account.name || account.uid, currency: account.currency.toUpperCase() }, update: { displayName: account.name || account.uid, currency: account.currency.toUpperCase() } });
        connectionId = old.id;
      } else {
        const connection = await settings.db.bankConnection.create({ data: { householdId: auth.householdId, institution: result.institution, countryCode: state.country, consentUntil: new Date(result.validUntil), status: 'ACTIVE', accounts: { create: result.accounts.map(a => ({ providerAccountUid: a.uid, displayName: a.name || a.uid, currency: a.currency.toUpperCase() })) } } });
        connectionId = connection.id;
      }
      await record(settings.db as never, request.id, auth.memberId, 'bank.connection.created', connectionId);
      return reply.redirect('/#/banks?connection=connected');
    } catch { return reply.redirect('/#/banks?connection=failed'); }
  });
  app.post<{ Body: Static<typeof mapping> }>('/banks/accounts/map', { schema: { body: mapping } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const { connectionId, providerAccountUid, accountId } = request.body;
    const remote = await tx.bankAccountMap.findFirst({ where: { connectionId, providerAccountUid, connection: { householdId: auth.householdId } } });
    if (!remote) throw new Problem(404, 'provider_account_missing');
    const account = await lockAccount(tx, auth.householdId, accountId);
    if (account.currency !== remote.currency) throw new Problem(409, 'account_currency_mismatch');
    const conflict = await tx.bankAccountMap.findFirst({ where: { accountId, connectionId: { not: connectionId } } });
    if (conflict) throw new Problem(409, 'account_already_mapped');
    await tx.bankAccountMap.update({ where: { id: remote.id }, data: { accountId } });
    await record(tx, request.id, auth.memberId, 'bank.account.mapped', remote.id);
    return { status: 200, body: { mapped: true } };
  }));
  app.post<{ Params: Static<typeof connectionParams> }>('/banks/:id/sync', { schema: { params: connectionParams } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const result = await syncConnection(bank, tx, request.params.id, auth.householdId, auth.memberId, request.id);
    return { status: 200, body: result };
  }));
  app.get('/banks/imports', async (request, reply) => read(settings, request, reply, async (db, auth) => db.bankImport.findMany({ where: { connection: { householdId: auth.householdId } }, include: { connection: { select: { institution: true } }, transaction: { select: { id: true, accountId: true, date: true, amountCents: true } } }, orderBy: { firstSeenAt: 'desc' }, take: 200 })));
  app.post<{ Params: Static<typeof reviewParams> }>('/banks/imports/:id/review', { schema: { params: reviewParams } }, async (request, reply) => write(settings, request, reply, true, async (tx, auth) => {
    const result = await tx.bankImport.updateMany({ where: { id: request.params.id, connection: { householdId: auth.householdId }, status: { in: ['IMPORTED', 'NEEDS_REVIEW'] } }, data: { status: 'REVIEWED', reviewedAt: new Date() } });
    if (!result.count) throw new Problem(404, 'import_missing');
    await record(tx, request.id, auth.memberId, 'bank.import.reviewed', request.params.id);
    return { status: 200, body: { reviewed: true } };
  }));
}

async function syncConnection(bank: BankSettings, tx: Prisma.TransactionClient, connectionId: string, householdId: number, actorId: string, requestId: string) {
  const connection = await tx.bankConnection.findFirst({ where: { id: connectionId, householdId }, include: { accounts: { where: { accountId: { not: null } } } } });
  if (!connection) throw new Problem(404, 'connection_missing');
  if (connection.consentUntil <= new Date()) {
    await tx.bankConnection.update({ where: { id: connection.id }, data: { status: 'RENEWAL_REQUIRED' } });
    throw new Problem(409, 'consent_expired');
  }
  if (!connection.accounts.length) throw new Problem(409, 'account_mapping_required');
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(834794, hashtext(${connection.id}))::text`;
  const provider = await configured(bank, tx); let imported = 0; let review = 0;
  for (const map of connection.accounts.slice(0, 20)) {
    const remote = await provider.transactions(map.providerAccountUid, new Date(Date.now() - 90 * 86400_000).toISOString().slice(0, 10), new Date().toISOString().slice(0, 10));
    for (const item of remote.slice(0, 500)) {
      if (item.status && !['BOOK', 'BOOKED'].includes(item.status)) continue;
      const providerId = identity(item, map.providerAccountUid);
      if (await tx.bankImport.findFirst({ where: { providerAccountUid: map.providerAccountUid, providerTransactionId: providerId } })) continue;
      const amount = cents(item.transaction_amount?.amount ?? ''); const dateText = item.booking_date ?? item.value_date ?? ''; const currency = item.transaction_amount?.currency?.toUpperCase() ?? '';
      let issue: string | null = null; let date: Date | null = null;
      try { date = parseDay(dateText); } catch { issue = 'INVALID_DATE'; }
      if (amount === null) issue = 'INVALID_AMOUNT';
      if (currency !== map.currency) issue = 'CURRENCY_MISMATCH';
      if (!issue && date) {
        try { await requireOpenEntryDate(tx, map.accountId!, date, false); } catch { issue = 'LOCKED_STATEMENT'; }
      }
      const description = (item.remittance_information ?? []).join(' ').trim().slice(0, 500) || 'Bank transaction';
      const importedRow = await tx.bankImport.create({ data: { connectionId: connection.id, providerAccountUid: map.providerAccountUid, providerTransactionId: providerId, sourceDate: date, sourceDateRaw: dateText.slice(0, 80), amountCents: amount, sourceAmount: (item.transaction_amount?.amount ?? '').slice(0, 80), currency: issue ? null : currency, sourceCurrency: (item.transaction_amount?.currency ?? '').slice(0, 16), description, status: issue ? 'NEEDS_REVIEW' : 'IMPORTED', issue } });
      if (issue) { review++; continue; }
      const entry = await tx.transaction.create({ data: { householdId, accountId: map.accountId!, date: date!, amountCents: amount! * (item.credit_debit_indicator === 'DBIT' ? -1 : 1), currency, memo: description, cleared: false, createdBy: actorId } });
      await tx.bankImport.update({ where: { id: importedRow.id }, data: { transactionId: entry.id } });
      await audit(tx, requestId, actorId, 'transaction.created', entry.id); imported++;
    }
  }
  await tx.bankConnection.update({ where: { id: connection.id }, data: { lastSyncAt: new Date(), lastSyncStatus: 'SUCCESS', lastSyncError: null } });
  await record(tx, requestId, actorId, 'bank.sync.completed', connection.id, { imported, review });
  return { imported, needsReview: review };
}

async function signEnableBanking(appId: string, privateKey: string) {
  const { sign } = await import('node:crypto'); const now = Math.floor(Date.now() / 1000);
  const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url'); const head = enc({ typ: 'JWT', alg: 'RS256', kid: appId }); const body = enc({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: now, exp: now + 3600 }); const input = `${head}.${body}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}
