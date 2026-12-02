import type {
  Account, Payee, Prisma, PrismaClient, Reconciliation, Transaction, Transfer,
} from '../generated/prisma/client.js';
import { record } from '../access/repository.js';
import { Problem } from './http.js';
import type { DB } from './http.js';

export type AccountView = {
  id: string;
  name: string;
  type: Account['type'];
  currency: string;
  openingBalanceCents: number;
  balanceCents: number;
  clearedBalanceCents: number;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type PayeeView = {
  id: string;
  name: string;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type ReconciliationView = {
  id: string;
  accountId: string;
  statementDate: string;
  statementBalanceCents: number;
  openingBalanceCents: number;
  clearedBalanceCents: number;
  differenceCents: number;
  status: Reconciliation['status'];
  lockedEntryCount: number;
  version: number;
  createdAt: string;
  updatedAt: string;
  reopenedAt: string | null;
};

export type TransferView = {
  id: string;
  fromAccountId: string;
  toAccountId: string;
  date: string;
  amountCents: number;
  currency: string;
  memo: string | null;
  cleared: boolean;
  fromDate: string;
  toDate: string;
  fromCleared: boolean;
  toCleared: boolean;
  fromLocked: boolean;
  toLocked: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type EntryView = {
  id: string;
  accountId: string;
  date: string;
  amountCents: number;
  currency: string;
  payee: { id: string; name: string } | null;
  category: { id: string; name: string } | null;
  memo: string | null;
  cleared: boolean;
  kind: Transaction['kind'];
  transferId: string | null;
  transfer: TransferView | null;
  reconciliationId: string | null;
  locked: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  splits: {
    id: string;
    amountCents: number;
    memo: string | null;
    payee: { id: string; name: string } | null;
    category: { id: string; name: string } | null;
  }[];
};

const legStatus = { accountId: true, date: true, cleared: true, lockedAt: true } as const;

export const entryInclude = {
  payee: { select: { id: true, name: true } },
  category: { select: { id: true, name: true } },
  transfer: {
    select: {
      id: true, fromAccountId: true, toAccountId: true, date: true, amountCents: true,
      currency: true, memo: true, version: true, createdAt: true, updatedAt: true,
      legs: { select: legStatus },
    },
  },
  splits: {
    orderBy: { id: 'asc' as const },
    select: {
      id: true, amountCents: true, memo: true,
      payee: { select: { id: true, name: true } },
      category: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.TransactionInclude;

type EntryRecord = Prisma.TransactionGetPayload<{ include: typeof entryInclude }>;
type TransferFields = Pick<Transfer, 'id' | 'fromAccountId' | 'toAccountId' | 'date' | 'amountCents'
  | 'currency' | 'memo' | 'version' | 'createdAt' | 'updatedAt'> & {
  legs: Pick<Transaction, keyof typeof legStatus>[];
};

export function isoDay(value: Date) {
  return value.toISOString().slice(0, 10);
}

export function parseDay(value: string) {
  const parsed = new Date(value + 'T00:00:00.000Z');
  if (Number.isNaN(parsed.getTime()) || isoDay(parsed) !== value) throw new Problem(400, 'invalid_date');
  return parsed;
}

export function trimmed(value: string) {
  const text = value.trim();
  if (!text) throw new Problem(400, 'invalid_input');
  return text;
}

export function transferView(transfer: TransferFields): TransferView {
  const from = transfer.legs.find(leg => leg.accountId === transfer.fromAccountId);
  const to = transfer.legs.find(leg => leg.accountId === transfer.toAccountId);
  return {
    id: transfer.id,
    fromAccountId: transfer.fromAccountId,
    toAccountId: transfer.toAccountId,
    date: isoDay(transfer.date),
    amountCents: transfer.amountCents,
    currency: transfer.currency,
    memo: transfer.memo,
    cleared: !!from?.cleared && !!to?.cleared,
    fromDate: isoDay(from?.date ?? transfer.date),
    toDate: isoDay(to?.date ?? transfer.date),
    fromCleared: from?.cleared ?? false,
    toCleared: to?.cleared ?? false,
    fromLocked: !!from?.lockedAt,
    toLocked: !!to?.lockedAt,
    version: transfer.version,
    createdAt: transfer.createdAt.toISOString(),
    updatedAt: transfer.updatedAt.toISOString(),
  };
}

export function entryView(entry: EntryRecord): EntryView {
  return {
    id: entry.id,
    accountId: entry.accountId,
    date: isoDay(entry.date),
    amountCents: entry.amountCents,
    currency: entry.currency,
    payee: entry.payee,
    category: entry.category,
    memo: entry.memo,
    cleared: entry.cleared,
    kind: entry.kind,
    transferId: entry.transferId,
    transfer: entry.transfer ? transferView(entry.transfer) : null,
    reconciliationId: entry.reconciliationId,
    locked: entry.lockedAt !== null,
    version: entry.version,
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
    splits: entry.splits.map(split => ({
      id: split.id,
      amountCents: split.amountCents,
      memo: split.memo,
      payee: split.payee,
      category: split.category,
    })),
  };
}

export function reconciliationView(record: Reconciliation): ReconciliationView {
  return {
    id: record.id,
    accountId: record.accountId,
    statementDate: isoDay(record.statementDate),
    statementBalanceCents: record.statementBalanceCents,
    openingBalanceCents: record.openingBalanceCents,
    clearedBalanceCents: record.clearedBalanceCents,
    differenceCents: record.differenceCents,
    status: record.status,
    lockedEntryCount: record.lockedEntryCount,
    version: record.version,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    reopenedAt: record.reopenedAt?.toISOString() ?? null,
  };
}

export function accountView(account: Account, totals: { balanceCents: number; clearedBalanceCents: number }): AccountView {
  return {
    id: account.id,
    name: account.name,
    type: account.type,
    currency: account.currency,
    openingBalanceCents: account.openingBalanceCents,
    balanceCents: account.openingBalanceCents + totals.balanceCents,
    clearedBalanceCents: account.openingBalanceCents + totals.clearedBalanceCents,
    version: account.version,
    createdAt: account.createdAt.toISOString(),
    updatedAt: account.updatedAt.toISOString(),
  };
}

export function payeeView(payee: Payee): PayeeView {
  return {
    id: payee.id,
    name: payee.name,
    version: payee.version,
    createdAt: payee.createdAt.toISOString(),
    updatedAt: payee.updatedAt.toISOString(),
  };
}

// Balances are derived from entries only. Opening balances are added once here
// so every register, list and reconciliation reads the same arithmetic.
export async function balances(db: DB | PrismaClient, householdId: number, accountIds?: string[]) {
  const where: Prisma.TransactionWhereInput = {
    householdId,
    ...(accountIds ? { accountId: { in: accountIds } } : {}),
  };
  const [all, cleared] = await Promise.all([
    db.transaction.groupBy({ by: ['accountId'], where, _sum: { amountCents: true } }),
    db.transaction.groupBy({ by: ['accountId'], where: { ...where, cleared: true }, _sum: { amountCents: true } }),
  ]);
  const result = new Map<string, { balanceCents: number; clearedBalanceCents: number }>();
  for (const row of all) {
    result.set(row.accountId, { balanceCents: row._sum.amountCents ?? 0, clearedBalanceCents: 0 });
  }
  for (const row of cleared) {
    const current = result.get(row.accountId) ?? { balanceCents: 0, clearedBalanceCents: 0 };
    result.set(row.accountId, { ...current, clearedBalanceCents: row._sum.amountCents ?? 0 });
  }
  return result;
}

export function totalsFor(map: Map<string, { balanceCents: number; clearedBalanceCents: number }>, accountId: string) {
  return map.get(accountId) ?? { balanceCents: 0, clearedBalanceCents: 0 };
}

export async function lockAccount(tx: DB, householdId: number, accountId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Account"
    WHERE "id" = ${accountId}::uuid AND "householdId" = ${householdId}
    FOR UPDATE`;
  if (!rows[0]) throw new Problem(404, 'account_missing');
  return tx.account.findUniqueOrThrow({ where: { id: rows[0].id } });
}

export function latestLockedStatement(tx: DB, accountId: string) {
  return tx.reconciliation.findFirst({
    where: { accountId, status: 'LOCKED' },
    orderBy: { statementDate: 'desc' },
  });
}

export async function requireOpenEntryDate(tx: DB, accountId: string, date: Date, cleared: boolean) {
  if (!cleared) return;
  const latest = await latestLockedStatement(tx, accountId);
  if (latest && date <= latest.statementDate) {
    throw new Problem(409, 'statement_locked', { latestStatementDate: isoDay(latest.statementDate) });
  }
}

export async function requireAccount(db: DB | PrismaClient, householdId: number, accountId: string) {
  const account = await db.account.findFirst({ where: { id: accountId, householdId } });
  if (!account) throw new Problem(404, 'account_missing');
  return account;
}

export async function requirePayee(db: DB | PrismaClient, householdId: number, payeeId: string) {
  const payee = await db.payee.findFirst({ where: { id: payeeId, householdId } });
  if (!payee) throw new Problem(404, 'payee_missing');
  return payee;
}

export async function lockPayee(tx: DB, householdId: number, payeeId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Payee"
    WHERE "id" = ${payeeId}::uuid AND "householdId" = ${householdId}
    FOR UPDATE`;
  if (!rows[0]) throw new Problem(404, 'payee_missing');
  return tx.payee.findUniqueOrThrow({ where: { id: rows[0].id } });
}

export async function audit(tx: DB, requestId: string, actorId: string, event: Parameters<typeof record>[3], target: string,
  details?: import('../generated/prisma/client.js').Prisma.InputJsonValue) {
  await record(tx, requestId, actorId, event, target, details);
}

export function splitTotal(splits: { amountCents: number }[]) {
  return splits.reduce((total, split) => total + split.amountCents, 0);
}
