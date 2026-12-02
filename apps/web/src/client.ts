export type Role = 'ADMIN' | 'MEMBER';

export type Identity = {
  household: string;
  member: { id: string; email: string; role: Role };
  session: { id: string; expiresAt: string };
};

export type AccessState = {
  phase: 'setup' | 'login' | 'signed-in';
  identity: Identity | null;
  setupAvailable: boolean;
  mailAvailable: boolean;
  serverTime: string;
};

export type Member = {
  id: string; email: string; role: Role; enabled: boolean; emailVerified?: boolean; createdAt: string;
};
export type Session = { id: string; current: boolean; issuedAt: string; expiresAt: string };

export type AccountType = 'CASH' | 'CHECKING' | 'SAVINGS';
export type Account = {
  id: string; name: string; type: AccountType; currency: string;
  openingBalanceCents: number; balanceCents: number; clearedBalanceCents: number;
  version: number; createdAt: string; updatedAt: string;
};
export type Payee = { id: string; name: string; version: number; createdAt: string; updatedAt: string };
export type Transfer = {
  id: string; fromAccountId: string; toAccountId: string; date: string; amountCents: number;
  fromDate: string; toDate: string;
  currency: string; memo: string | null; fromCleared: boolean; toCleared: boolean;
  fromLocked: boolean; toLocked: boolean; version: number; createdAt: string; updatedAt: string;
};
export type Split = {
  id: string; amountCents: number; memo: string | null; payee: { id: string; name: string } | null;
  category: { id: string; name: string } | null;
};
export type Entry = {
  id: string; accountId: string; date: string; amountCents: number; currency: string;
  payee: { id: string; name: string } | null; category: { id: string; name: string } | null;
  memo: string | null; cleared: boolean;
  kind: 'STANDARD' | 'ADJUSTMENT'; transferId: string | null; transfer: Transfer | null;
  reconciliationId: string | null; locked: boolean; version: number;
  createdAt: string; updatedAt: string; splits: Split[];
};
export type Reconciliation = {
  id: string; accountId: string; statementDate: string; statementBalanceCents: number;
  openingBalanceCents: number; clearedBalanceCents: number; differenceCents: number;
  status: 'LOCKED' | 'REOPENED'; lockedEntryCount: number; version: number;
  createdAt: string; updatedAt: string; reopenedAt: string | null;
};
export type Register = { account: Account; entries: Entry[]; reconciliations: Reconciliation[] };
export type BudgetCategory = {
  id: string; name: string; position: number; assignmentVersion: number;
  assignedCents: number; activityCents: number; availableCents: number;
};
export type BudgetGroup = {
  id: string; name: string; position: number; assignedCents: number;
  activityCents: number; availableCents: number; categories: BudgetCategory[];
};
export type BudgetActivity = {
  entryId: string; version: number; date: string; payee: string | null; memo: string | null;
  account: string; locked: boolean; splitId: string | null; amountCents: number; description: string;
  categoryId: string | null; categoryName: string | null; openingSettlement: boolean;
};
export type Budget = {
  month: string; startMonth: string; currentMonth: string; canAssign: boolean;
  openingBalanceCents: number; toAssignCents: number; assignedCents: number;
  activityCents: number; availableCents: number; uncategorizedCents: number;
  overspendingCents: number; overspendingByCategory: { categoryId: string; amountCents: number; categoryName: string }[];
  groups: BudgetGroup[]; activity: BudgetActivity[];
};

export class RequestError extends Error {
  constructor(public status: number, public reason: string, public sessionId?: string,
    public payload?: Record<string, unknown>) {
    super(reason);
  }
}

function writeKey() {
  return globalThis.crypto?.randomUUID?.()
    ?? `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
}

export async function request<T>(path: string, method = 'GET', body?: object, sessionId?: string,
  key?: string, timeoutMs = 8000): Promise<T> {
  return sendRequest(path, method, body === undefined ? undefined : JSON.stringify(body), sessionId, key, timeoutMs);
}

async function sendRequest<T>(path: string, method: string, body?: string, sessionId?: string,
  key?: string, timeoutMs = 8000): Promise<T> {
  const headers: Record<string, string> = {};
  if (sessionId) headers['X-Euroflow-Session'] = sessionId;
  if (key) headers['X-Idempotency-Key'] = key;
  if (method !== 'GET' && body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api' + path, {
    method,
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(method === 'GET' || body === undefined ? {} : { body }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new RequestError(response.status, payload?.error ?? 'unavailable', sessionId,
      payload && typeof payload === 'object' ? payload : undefined);
  }
  return response.status === 204 ? undefined as T : response.json();
}

type LedgerMethod = 'POST' | 'PATCH' | 'DELETE';
type LedgerActor = { memberId: string; sessionId: string };
type LedgerWrite = {
  path: string; method: LedgerMethod; body: string; key: string;
  sessionId: string; onRetryConfirmed?: () => void;
};
type PendingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type StoredLedgerWrite = Pick<LedgerWrite, 'path' | 'method' | 'body' | 'key'>;

function pendingKey(memberId: string) {
  return `euroflow:pending-ledger-write:${memberId}`;
}

function storedLedgerWrite(value: unknown): StoredLedgerWrite | null {
  if (!value || typeof value !== 'object') return null;
  const operation = value as Partial<StoredLedgerWrite>;
  if (typeof operation.path !== 'string' || !operation.path.startsWith('/')) return null;
  if (operation.method !== 'POST' && operation.method !== 'PATCH' && operation.method !== 'DELETE') return null;
  if (typeof operation.body !== 'string' || typeof operation.key !== 'string') return null;
  return { path: operation.path, method: operation.method, body: operation.body, key: operation.key };
}

export function createLedgerWriter(storage?: PendingStorage | null) {
  const pending = new Map<string, LedgerWrite>();
  let sending = false;
  let browserStorage = storage ?? null;
  let persistenceRequired = storage !== undefined && storage !== null;
  let storageFailed = false;
  if (storage === undefined && typeof window !== 'undefined') {
    persistenceRequired = true;
    try { browserStorage = window.sessionStorage; } catch { storageFailed = true; }
  }

  function getPending(memberId: string) {
    const current = pending.get(memberId);
    if (current || !browserStorage || storageFailed) return current;
    try {
      const saved = browserStorage.getItem(pendingKey(memberId));
      if (!saved) return undefined;
      const operation = storedLedgerWrite(JSON.parse(saved));
      if (!operation) {
        browserStorage.removeItem(pendingKey(memberId));
        return undefined;
      }
      const restored: LedgerWrite = { ...operation, sessionId: '' };
      pending.set(memberId, restored);
      return restored;
    } catch {
      storageFailed = true;
      return undefined;
    }
  }

  function savePending(memberId: string, operation: LedgerWrite) {
    if (storageFailed || (persistenceRequired && !browserStorage)) {
      throw new RequestError(409, 'retry_storage_unavailable');
    }
    if (browserStorage) {
      try {
        const stored: StoredLedgerWrite = {
          path: operation.path, method: operation.method, body: operation.body, key: operation.key,
        };
        browserStorage.setItem(pendingKey(memberId), JSON.stringify(stored));
      } catch {
        storageFailed = true;
        throw new RequestError(409, 'retry_storage_unavailable');
      }
    }
    pending.set(memberId, operation);
  }

  function clearPending(memberId: string) {
    pending.delete(memberId);
    try { browserStorage?.removeItem(pendingKey(memberId)); } catch { /* The server result is already known. */ }
  }

  async function send(operation: LedgerWrite, actor: LedgerActor) {
    if (sending) throw new RequestError(409, 'write_in_progress');
    savePending(actor.memberId, operation);
    sending = true;
    try {
      await sendRequest(operation.path, operation.method, operation.body, actor.sessionId, operation.key);
      clearPending(actor.memberId);
    } catch (error) {
      if (!linkFailed(error)) clearPending(actor.memberId);
      throw error;
    } finally {
      sending = false;
    }
  }

  return {
    hasPending(memberId: string) {
      return !!getPending(memberId);
    },
    async write(path: string, method: LedgerMethod, body: object, actor: LedgerActor, onRetryConfirmed?: () => void) {
      const serialized = JSON.stringify(body);
      const operation = getPending(actor.memberId);
      if (operation) {
        if (operation.path !== path || operation.method !== method || operation.body !== serialized) {
          throw new RequestError(409, 'write_pending');
        }
        return send(operation, actor);
      }
      return send({ path, method, body: serialized, sessionId: actor.sessionId, key: writeKey(), onRetryConfirmed }, actor);
    },
    async retry(actor: LedgerActor) {
      const operation = getPending(actor.memberId);
      if (!operation || sending) return false;
      await send(operation, actor);
      if (operation.sessionId === actor.sessionId) operation.onRetryConfirmed?.();
      return true;
    },
  };
}

// A rejection only invalidates the session the request was made under. A late
// answer from an older tab must not clear a session signed in afterwards.
export function sessionRejected(error: unknown, currentSessionId?: string) {
  return error instanceof RequestError && error.status === 401
    && (!error.sessionId || error.sessionId === currentSessionId);
}

export function linkFailed(error: unknown) {
  return !!error && (!(error instanceof RequestError) || (error.status >= 500 && error.reason !== 'mail_off'));
}

const messages: Record<string, string> = {
  invalid_input: 'Check the values you entered.',
  wrong_origin: 'This URL differs from the origin configured on your Euroflow server.',
  setup_token: 'Check the setup token on your Euroflow server.',
  setup_complete: 'Setup has already been completed. Sign in to continue.',
  mail_off: 'Email delivery is disabled on the server.',
  invalid_code: 'This code is incorrect, expired, or used. Try again or request a new code.',
  rate_limited: 'Too many attempts. Try again in 10 minutes.',
  sign_in: 'Your session has ended. Sign in again.',
  admin_required: 'An administrator must make this change.',
  member_exists: 'This email is already in the household. You can restore access from the member list.',
  member_missing: 'This account could not be found.',
  last_admin: 'Another enabled administrator must sign in once before you can make this change.',
  session_mismatch: 'This tab shows a different sign-in session. Reload the page before making changes.',
  idempotency_key_required: 'This change could not be retried safely. Reload and try again.',
  idempotency_conflict: 'A retry key was reused with different values. Reload and try again.',
  retry_storage_unavailable: 'This browser cannot safely keep the write for retry. Enable session storage and try again.',
  stale_record: 'This record changed in another tab or earlier edit. Reload to see the current values.',
  invalid_money: 'Enter a non-zero amount in euros.',
  invalid_date: 'Enter a valid date.',
  account_missing: 'This account no longer exists.',
  account_in_use: 'This account has entries or reconciliations and cannot be deleted or change currency.',
  account_has_recurring_templates: 'Remove the recurring templates linked to this account before deleting it.',
  account_has_bank_mappings: 'Unmap the connected bank account before deleting this account.',
  template_has_confirmed_occurrences: 'A template with confirmed ledger entries cannot be removed.',
  account_reconciled: 'The opening balance cannot change after a reconciliation.',
  payee_missing: 'This payee no longer exists.',
  payee_exists: 'A payee with this name already exists.',
  payee_in_use: 'This payee is used by entries and cannot be deleted.',
  entry_missing: 'This entry no longer exists.',
  statement_locked: 'This cleared date is covered by a locked statement. Reopen that statement to make the change.',
  reopen_order: 'Reopen the latest locked statement first.',
  write_pending: 'Retry the previous write before submitting another change.',
  write_in_progress: 'A ledger write is still in progress.',
  entry_locked: 'This entry is locked by a reconciliation. Reopen the reconciliation to change it.',
  budget_unavailable: 'The household budget is not available yet. Reload and try again.',
  before_budget_start: 'That month is before the budget start month.',
  future_month: 'Assignments open when the month begins.',
  group_exists: 'A category group with this name already exists.',
  group_missing: 'This category group no longer exists.',
  category_exists: 'A category with this name already exists in the group.',
  category_missing: 'This category no longer exists.',
  category_split_conflict: 'Choose categories on split lines instead of the parent transaction.',
  split_categories_required: 'Choose a category for each split line.',
  transfer_entry: 'This is one side of a transfer. Edit the transfer instead.',
  transfer_missing: 'This transfer no longer exists.',
  transfer_accounts: 'Choose two different accounts for a transfer.',
  transfer_corrupt: 'This transfer is incomplete. Contact the household administrator.',
  currency_mismatch: 'Transfers require accounts with the same currency.',
  splits_mismatch: 'Split lines must add up exactly to the entry amount.',
  splits_required: 'This entry has splits. Review the split lines before changing the amount.',
  reconciliation_missing: 'This reconciliation no longer exists.',
  reconciliation_mismatch: 'The cleared entries do not match the statement balance. Review the difference.',
  reconciliation_order: 'A new reconciliation must use a later statement date than the last locked one.',
  already_reopened: 'This reconciliation is already reopened.',
  unavailable: 'The home server is unavailable. Check your connection before trying again.',
};

export function describe(error: unknown) {
  return messages[error instanceof RequestError ? error.reason : 'unavailable'] ?? messages.unavailable;
}

export function money(cents: number, currency = 'EUR') {
  return new Intl.NumberFormat('en-IE', { style: 'currency', currency }).format(cents / 100);
}

export function parseMoney(text: string): number | null {
  const value = text.trim();
  const cleaned = /^-?\d+,\d{1,2}$/.test(value) ? value.replace(',', '.')
    : /^-?\d{1,3}(,\d{3})+\.\d{1,2}$/.test(value) ? value.replaceAll(',', '') : value;
  if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const negative = cleaned.startsWith('-');
  const digits = negative ? cleaned.slice(1) : cleaned;
  const [whole, fraction = ''] = digits.split('.');
  const cents = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
  if (!Number.isSafeInteger(cents)) return null;
  return negative && cents !== 0 ? -cents : cents;
}

export function today() {
  return new Date().toISOString().slice(0, 10);
}

export const roles = { ADMIN: 'Administrator', MEMBER: 'Member' };

export function utc(iso: string) {
  return new Date(iso).toISOString().slice(0, 19).replace('T', ' ');
}
