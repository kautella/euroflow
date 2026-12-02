import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import {
  describe, money, parseMoney, request, RequestError, today,
} from './client';
import type {
  Account, AccountType, Entry, Payee, Reconciliation, Register,
} from './client';
import { useConnection } from './connection';
import {
  Button, Card, Confirm, Field, GridTable, Heading, Input, Notice, Pill, Segments, Select, Spinner,
} from './components';

const types: { value: AccountType; label: string }[] = [
  { value: 'CHECKING', label: 'Checking' },
  { value: 'SAVINGS', label: 'Savings' },
  { value: 'CASH', label: 'Cash' },
];

function typeLabel(type: AccountType) {
  return types.find(item => item.value === type)?.label ?? type;
}

function centsInput(cents: number) {
  return (cents / 100).toFixed(2);
}

function accountName(accounts: Account[] | undefined, id: string) {
  return accounts?.find(account => account.id === id)?.name ?? 'Transfer';
}

export function Accounts() {
  const { identity } = useConnection();
  return <AccountList key={identity.session.id + ':' + identity.member.role} />;
}

function AccountList() {
  const { identity, connected, writeLedger, notifyFailure } = useConnection();
  const admin = identity.member.role === 'ADMIN';
  const query = useQuery({
    queryKey: ['accounts', identity.session.id],
    queryFn: () => request<Account[]>('/accounts', 'GET', undefined, identity.session.id),
    enabled: connected, networkMode: 'always', refetchInterval: 5000,
  });
  const [name, setName] = useState('');
  const [type, setType] = useState<AccountType>('CHECKING');
  const [opening, setOpening] = useState('0.00');
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'error' | 'notice' }>();
  useEffect(() => { if (query.error) notifyFailure(query.error); }, [query.error, notifyFailure]);

  const rows = query.error instanceof RequestError && query.error.status < 500 ? undefined : query.data;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!connected || pending) return;
    const openingBalanceCents = parseMoney(opening || '0');
    if (openingBalanceCents === null) {
      setMessage({ text: 'Enter an opening balance in euros, for example 0.00.', tone: 'error' });
      return;
    }
    setPending(true);
    setMessage(undefined);
    try {
      const reset = () => {
        setName('');
        setOpening('0.00');
      };
      await writeLedger('/accounts', 'POST', { name: name.trim(), type, currency: 'EUR', openingBalanceCents }, reset);
      reset();
      setMessage({ text: 'Account created.', tone: 'notice' });
      await query.refetch();
    } catch (error) {
      setMessage({ text: describe(error), tone: 'error' });
    } finally {
      setPending(false);
    }
  }

  return <>
    <Heading path="Accounts" title="Accounts" />
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    <Card title="Ledger accounts">
      {query.error && !rows && <Notice tone="error">{describe(query.error)}</Notice>}
      {rows && rows.length === 0 && <p className="muted">No accounts yet. Create the household’s first cash, checking or savings account.</p>}
      {rows && rows.length > 0 && <GridTable label="Ledger accounts"
        columns={['Account', 'Type', 'Currency', 'Opening', 'Cleared', 'Balance', '']}>
        {rows.map(account => <tr key={account.id}>
          <th scope="row"><Link to="/accounts/$accountId" params={{ accountId: account.id }}>{account.name}</Link></th>
          <td>{typeLabel(account.type)}</td>
          <td className="numeric">{account.currency}</td>
          <td className="numeric">{money(account.openingBalanceCents, account.currency)}</td>
          <td className="numeric">{money(account.clearedBalanceCents, account.currency)}</td>
          <td className="numeric">{money(account.balanceCents, account.currency)}</td>
          <td><Link className="action" to="/accounts/$accountId" params={{ accountId: account.id }}>Open register</Link></td>
        </tr>)}
      </GridTable>}
      {!rows && !query.error && <p className="muted">{connected ? 'Loading accounts…' : 'This tab has no account data to show.'}</p>}
    </Card>
    {admin ? <Card title="New account">
      <p className="muted">Use one account per real cash, checking or savings balance. The opening balance is the starting point before any entries.</p>
      <form onSubmit={submit}>
        <fieldset className="form-grid" disabled={!connected || pending}>
          <Field id="account-name" label="Name">
            <Input id="account-name" required maxLength={120} value={name} onChange={event => setName(event.target.value)} />
          </Field>
          <Field id="account-type" label="Type">
            <Select id="account-type" value={type} onChange={event => setType(event.target.value as AccountType)}>
              {types.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </Field>
          <Field id="account-currency" label="ISO currency">
            <Input id="account-currency" value="EUR" readOnly />
          </Field>
          <Field id="account-opening" label="Opening balance">
            <Input id="account-opening" required inputMode="decimal" value={opening}
              onChange={event => setOpening(event.target.value)} />
          </Field>
          <Button type="submit" appearance="primary">{pending && <Spinner />}Create account</Button>
        </fieldset>
      </form>
    </Card> : <Notice tone="warning">Members can view the shared ledger. Only administrators can add or change accounts, payees, entries and reconciliations.</Notice>}
  </>;
}

type SplitDraft = { amount: string; payeeId: string; categoryId: string; memo: string };

export function AccountRegister() {
  const { accountId } = useParams({ strict: false }) as { accountId: string };
  const { identity } = useConnection();
  return <RegisterBody key={identity.session.id + ':' + accountId} accountId={accountId} />;
}

function RegisterBody({ accountId }: { accountId: string }) {
  const { identity, connected, writeLedger, notifyFailure } = useConnection();
  const admin = identity.member.role === 'ADMIN';
  const session = identity.session.id;
  const register = useQuery({
    queryKey: ['account', session, accountId],
    queryFn: () => request<Register>(`/accounts/${accountId}`, 'GET', undefined, session),
    enabled: connected, networkMode: 'always', refetchInterval: 5000,
  });
  const accounts = useQuery({
    queryKey: ['accounts', session],
    queryFn: () => request<Account[]>('/accounts', 'GET', undefined, session),
    enabled: connected, networkMode: 'always', refetchInterval: 5000,
  });
  const payees = useQuery({
    queryKey: ['payees', session],
    queryFn: () => request<Payee[]>('/payees', 'GET', undefined, session),
    enabled: connected, networkMode: 'always', refetchInterval: 5000,
  });

  const [message, setMessage] = useState<{ text: string; tone: 'error' | 'notice' }>();
  const [pending, setPending] = useState(false);

  const [date, setDate] = useState(today);
  const [direction, setDirection] = useState<'out' | 'in'>('out');
  const [amount, setAmount] = useState('');
  const [payeeId, setPayeeId] = useState('');
  const [memo, setMemo] = useState('');
  const [cleared, setCleared] = useState(false);
  const [splitMode, setSplitMode] = useState(false);
  const [splits, setSplits] = useState<SplitDraft[]>([]);
  const [editing, setEditing] = useState<Entry | null>(null);

  const [transferDirection, setTransferDirection] = useState<'from' | 'to'>('from');
  const [transferAccount, setTransferAccount] = useState('');
  const [transferDate, setTransferDate] = useState(today);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [transferAmount, setTransferAmount] = useState('');
  const [transferMemo, setTransferMemo] = useState('');
  const [fromCleared, setFromCleared] = useState(false);
  const [toCleared, setToCleared] = useState(false);
  const [editingTransfer, setEditingTransfer] = useState<Entry | null>(null);
  const [transferEditDate, setTransferEditDate] = useState(today);
  const [editFromDate, setEditFromDate] = useState('');
  const [editToDate, setEditToDate] = useState('');
  const [transferEditAmount, setTransferEditAmount] = useState('');
  const [transferEditMemo, setTransferEditMemo] = useState('');
  const [editFromCleared, setEditFromCleared] = useState(false);
  const [editToCleared, setEditToCleared] = useState(false);

  const [statementDate, setStatementDate] = useState(today);
  const [statementBalance, setStatementBalance] = useState('');
  const [mismatch, setMismatch] = useState<{ differenceCents: number; clearedBalanceCents: number }>();
  const [adjustmentAmount, setAdjustmentAmount] = useState('');
  const [adjustmentMemo, setAdjustmentMemo] = useState('');
  const [deleting, setDeleting] = useState<Entry>();
  const [reopening, setReopening] = useState<Reconciliation>();

  useEffect(() => { if (register.error) notifyFailure(register.error); }, [register.error, notifyFailure]);
  useEffect(() => { if (accounts.error) notifyFailure(accounts.error); }, [accounts.error, notifyFailure]);
  useEffect(() => { if (payees.error) notifyFailure(payees.error); }, [payees.error, notifyFailure]);

  const data = register.data;
  const account = data?.account;
  const otherAccounts = useMemo(
    () => accounts.data?.filter(candidate => candidate.id !== accountId
      && candidate.currency === account?.currency) ?? [],
    [accounts.data, accountId, account?.currency],
  );

  const amountCents = parseMoney(amount);
  const signedAmount = amountCents === null ? null : direction === 'out' ? -Math.abs(amountCents) : Math.abs(amountCents);
  const splitCents = splits.map(line => parseMoney(line.amount));
  const splitSum = splitCents.reduce<number>((total, value) => total + (value ?? 0), 0);
  const splitRemaining = signedAmount === null ? null : signedAmount - splitSum;

  async function act(path: string, method: 'POST' | 'PATCH' | 'DELETE', body: object,
    feedback: string, after?: () => void) {
    if (!connected || pending) return;
    setPending(true);
    setMessage(undefined);
    try {
      await writeLedger(path, method, body, after);
      after?.();
      setMessage({ text: feedback, tone: 'notice' });
      await Promise.all([register.refetch(), accounts.refetch(), payees.refetch()]);
    } catch (error) {
      if (error instanceof RequestError && error.reason === 'reconciliation_mismatch') {
        setMismatch({
          differenceCents: Number(error.payload?.differenceCents ?? 0),
          clearedBalanceCents: Number(error.payload?.clearedBalanceCents ?? 0),
        });
        setAdjustmentAmount(centsInput(Number(error.payload?.differenceCents ?? 0)));
        setMessage({ text: describe(error), tone: 'error' });
      } else {
        setMessage({ text: describe(error), tone: 'error' });
      }
    } finally {
      setPending(false);
    }
  }

  function resetTransaction() {
    setEditing(null);
    setDate(today());
    setDirection('out');
    setAmount('');
    setPayeeId('');
    setMemo('');
    setCleared(false);
    setSplitMode(false);
    setSplits([]);
  }

  function beginEdit(entry: Entry) {
    if (entry.transfer) {
      beginTransferEdit(entry);
      return;
    }
    setEditing(entry);
    setDate(entry.date);
    setDirection(entry.amountCents < 0 ? 'out' : 'in');
    setAmount(centsInput(Math.abs(entry.amountCents)));
    setPayeeId(entry.payee?.id ?? '');
    setMemo(entry.memo ?? '');
    setCleared(entry.cleared);
    setSplitMode(entry.splits.length > 0);
    setSplits(entry.splits.map(line => ({
      amount: centsInput(line.amountCents),
      payeeId: line.payee?.id ?? '',
      categoryId: line.category?.id ?? '',
      memo: line.memo ?? '',
    })));
    document.getElementById('entry-form')?.scrollIntoView({ block: 'start' });
  }

  async function submitTransaction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (signedAmount === null || signedAmount === 0) {
      setMessage({ text: 'Enter a non-zero amount in euros.', tone: 'error' });
      return;
    }
    let splitLines: { amountCents: number; payeeId: string | null; categoryId: string | null; memo: string | null }[] | null = null;
    if (splitMode) {
      if (splits.length === 0) {
        setMessage({ text: 'Add at least one split line.', tone: 'error' });
        return;
      }
      if (splitCents.some(value => value === null)) {
        setMessage({ text: 'Enter a valid amount for every split line.', tone: 'error' });
        return;
      }
      if (splitSum !== signedAmount) {
        setMessage({ text: 'Split lines must add up exactly to the entry amount.', tone: 'error' });
        return;
      }
      splitLines = splits.map(line => ({
        amountCents: parseMoney(line.amount) as number,
        payeeId: line.payeeId || null,
        categoryId: line.categoryId || null,
        memo: line.memo.trim() || null,
      }));
    }
    const base = {
      date,
      amountCents: signedAmount,
      payeeId: payeeId || null,
      categoryId: splitMode || (editing && editing.splits.length > 0) ? null : editing?.category?.id ?? null,
      memo: memo.trim() || null,
      cleared,
    };
    const body = editing
      ? {
        ...base,
        version: editing.version,
        ...(splitLines ? { splits: splitLines } : editing.splits.length > 0 ? { splits: null } : {}),
      }
      : { ...base, accountId, ...(splitLines ? { splits: splitLines } : {}) };
    await act(editing ? `/transactions/${editing.id}` : '/transactions',
      editing ? 'PATCH' : 'POST', body,
      editing ? 'Entry updated.' : 'Entry added.', resetTransaction);
  }

  function beginTransferEdit(entry: Entry) {
    const transfer = entry.transfer;
    if (!transfer) return;
    setEditing(null);
    setEditingTransfer(entry);
    setTransferEditDate(transfer.date);
    setEditFromDate(transfer.fromDate);
    setEditToDate(transfer.toDate);
    setTransferEditAmount(centsInput(transfer.amountCents));
    setTransferEditMemo(transfer.memo ?? '');
    setEditFromCleared(transfer.fromCleared);
    setEditToCleared(transfer.toCleared);
    document.getElementById('transfer-form')?.scrollIntoView({ block: 'start' });
  }

  async function submitTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editingTransfer?.transfer) {
      const cents = parseMoney(transferEditAmount);
      if (cents === null || cents <= 0) {
        setMessage({ text: 'Enter a positive transfer amount.', tone: 'error' });
        return;
      }
      const transfer = editingTransfer.transfer;
      await act(`/transfers/${transfer.id}`, 'PATCH', {
        version: transfer.version,
        date: transferEditDate,
        fromDate: editFromDate,
        toDate: editToDate,
        amountCents: cents,
        memo: transferEditMemo.trim() || null,
        fromCleared: editFromCleared,
        toCleared: editToCleared,
      }, 'Transfer updated.', () => {
        setEditingTransfer(null);
        setTransferEditMemo('');
      });
      return;
    }
    const cents = parseMoney(transferAmount);
    if (cents === null || cents <= 0) {
      setMessage({ text: 'Enter a positive transfer amount.', tone: 'error' });
      return;
    }
    if (!transferAccount) {
      setMessage({ text: 'Choose the other account for this transfer.', tone: 'error' });
      return;
    }
    const from = transferDirection === 'from' ? accountId : transferAccount;
    const to = transferDirection === 'from' ? transferAccount : accountId;
    await act('/transfers', 'POST', {
      fromAccountId: from,
      toAccountId: to,
      date: transferDate,
      fromDate: fromDate || undefined,
      toDate: toDate || undefined,
      amountCents: cents,
      memo: transferMemo.trim() || null,
      fromCleared,
      toCleared,
    }, 'Transfer created.', () => {
      setFromDate('');
      setToDate('');
      setTransferAmount('');
      setTransferMemo('');
      setFromCleared(false);
      setToCleared(false);
    });
  }

  async function submitReconciliation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cents = parseMoney(statementBalance);
    if (cents === null) {
      setMessage({ text: 'Enter the statement closing balance in euros.', tone: 'error' });
      return;
    }
    setMismatch(undefined);
    await act('/reconciliations', 'POST', {
      accountId, statementDate, statementBalanceCents: cents,
    }, 'Reconciliation locked the cleared entries through the statement date.');
  }

  async function postAdjustment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cents = parseMoney(adjustmentAmount);
    if (cents === null || cents === 0) {
      setMessage({ text: 'Enter a non-zero adjustment amount.', tone: 'error' });
      return;
    }
    if (!adjustmentMemo.trim()) {
      setMessage({ text: 'Write a reason for the adjustment.', tone: 'error' });
      return;
    }
    await act(`/accounts/${accountId}/adjustments`, 'POST', {
      date: statementDate, amountCents: cents, memo: adjustmentMemo.trim(),
    }, 'Adjustment posted. Reconcile again to lock the statement.', () => {
      setMismatch(undefined);
      setAdjustmentMemo('');
    });
  }

  if (!data) {
    return <>
      <Heading path="Accounts" title="Account register" action={<Link className="action" to="/accounts">All accounts</Link>} />
      {register.error ? <Notice tone="error">{describe(register.error)}</Notice>
        : <p className="muted">{connected ? 'Loading register…' : 'This tab has no register data to show.'}</p>}
    </>;
  }

  const editedTransfer = editingTransfer?.transfer;
  const sharedTransferLocked = editedTransfer?.fromLocked || editedTransfer?.toLocked;
  const latestLocked = data.reconciliations.find(record => record.status === 'LOCKED');
  const lockedCount = data.entries.filter(entry => entry.locked).length;
  const clearedEntries = data.entries.filter(entry => entry.cleared);
  const statementClearedCents = clearedEntries.reduce((total, entry) =>
    entry.date <= statementDate ? total + entry.amountCents : total, data.account.openingBalanceCents);
  const canAdd = admin && otherAccounts.length > 0;

  return <>
    <Heading path={`Accounts / ${account?.name ?? ''}`} title={account?.name ?? 'Account register'}
      action={<Link className="action" to="/accounts">All accounts</Link>} />
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    {!admin && <Notice tone="warning">You can view this shared register. Only administrators can change it.</Notice>}
    <div className="summary-grid">
      <Card title="Balance">
        <dl className="readout">
          <div><dt>Current</dt><dd className="money">{money(account!.balanceCents, account!.currency)}</dd></div>
          <div><dt>Cleared</dt><dd className="money">{money(account!.clearedBalanceCents, account!.currency)}</dd></div>
          <div><dt>Opening</dt><dd className="money">{money(account!.openingBalanceCents, account!.currency)}</dd></div>
        </dl>
      </Card>
      <Card title="Register">
        <dl className="readout">
          <div><dt>Type</dt><dd>{typeLabel(account!.type)}</dd></div>
          <div><dt>Currency</dt><dd>{account!.currency}</dd></div>
          <div><dt>Entries</dt><dd>{data.entries.length} · {clearedEntries.length} cleared · {lockedCount} locked</dd></div>
        </dl>
      </Card>
    </div>

    {admin && <Card title={editing ? `Edit entry · ${editing.date}` : 'Add an entry'}>
      <form id="entry-form" onSubmit={submitTransaction}>
        <fieldset className="form-grid" disabled={!connected || pending}>
          <Field id="entry-date" label="Date">
            <Input id="entry-date" type="date" required value={date} onChange={event => setDate(event.target.value)} />
          </Field>
          <Segments name="entry-direction" label="Direction" value={direction} select={setDirection}
            options={[{ value: 'out', label: 'Money out' }, { value: 'in', label: 'Money in' }]} />
          <Field id="entry-amount" label={`Amount (${account!.currency})`}>
            <Input id="entry-amount" required inputMode="decimal" value={amount}
              onChange={event => setAmount(event.target.value)} />
          </Field>
          <Field id="entry-payee" label="Payee">
            <Select id="entry-payee" value={payeeId} onChange={event => setPayeeId(event.target.value)}>
              <option value="">No payee</option>
              {(payees.data ?? []).map(payee => <option key={payee.id} value={payee.id}>{payee.name}</option>)}
            </Select>
          </Field>
          <Field id="entry-memo" label="Memo">
            <Input id="entry-memo" maxLength={500} value={memo} onChange={event => setMemo(event.target.value)} />
          </Field>
          <label className="choice"><input type="checkbox" checked={cleared}
            onChange={event => setCleared(event.target.checked)} />Cleared</label>
          <label className="choice"><input type="checkbox" checked={splitMode} onChange={event => {
            setSplitMode(event.target.checked);
            if (event.target.checked && splits.length === 0) setSplits([
              { amount: '', payeeId: '', categoryId: '', memo: '' },
              { amount: '', payeeId: '', categoryId: '', memo: '' },
            ]);
          }} />Split across payees</label>
          <div className="buttons">
            <Button type="submit" appearance="primary">{pending && <Spinner />}{editing ? 'Save entry' : 'Add entry'}</Button>
            {editing && <Button onClick={resetTransaction}>Cancel edit</Button>}
          </div>
        </fieldset>
      </form>
      {splitMode && <div className="split-box">
        <div className="split-head">
          <span className="path">Split lines</span>
          <span className={splitRemaining === 0 ? 'money positive' : 'money negative'}>
            Remaining {splitRemaining === null ? '—' : money(splitRemaining, account!.currency)}
          </span>
        </div>
        {splits.map((line, index) => <div className="split-line" key={index}>
          <Field id={`split-amount-${index}`} label="Amount">
            <Input id={`split-amount-${index}`} inputMode="decimal" value={line.amount}
              onChange={event => setSplits(current => current.map((item, at) =>
                at === index ? { ...item, amount: event.target.value } : item))} />
          </Field>
          <Field id={`split-payee-${index}`} label="Payee">
            <Select id={`split-payee-${index}`} value={line.payeeId}
              onChange={event => setSplits(current => current.map((item, at) =>
                at === index ? { ...item, payeeId: event.target.value } : item))}>
              <option value="">No payee</option>
              {(payees.data ?? []).map(payee => <option key={payee.id} value={payee.id}>{payee.name}</option>)}
            </Select>
          </Field>
          <Field id={`split-memo-${index}`} label="Memo">
            <Input id={`split-memo-${index}`} maxLength={280} value={line.memo}
              onChange={event => setSplits(current => current.map((item, at) =>
                at === index ? { ...item, memo: event.target.value } : item))} />
          </Field>
          <Button appearance="quiet" aria-label={`Remove split line ${index + 1}`}
            onClick={() => setSplits(current => current.filter((_, at) => at !== index))}>Remove</Button>
        </div>)}
        <Button onClick={() => setSplits(current => [...current, { amount: '', payeeId: '', categoryId: '', memo: '' }])}>Add split line</Button>
      </div>}
    </Card>}

    {admin && <Card title={editingTransfer ? 'Edit transfer' : 'Transfer between accounts'}>
      {editedTransfer ? <form id="transfer-form" onSubmit={submitTransfer}>
        <fieldset className="form-grid" disabled={!connected || pending}>
          <Field id="transfer-edit-date" label="Transfer date">
            <Input id="transfer-edit-date" type="date" required disabled={sharedTransferLocked} value={transferEditDate}
              onChange={event => setTransferEditDate(event.target.value)} />
          </Field>
          <Field id="transfer-edit-amount" label={`Amount (${account!.currency})`}>
            <Input id="transfer-edit-amount" required inputMode="decimal" disabled={sharedTransferLocked} value={transferEditAmount}
              onChange={event => setTransferEditAmount(event.target.value)} />
          </Field>
          <Field id="transfer-edit-memo" label="Memo">
            <Input id="transfer-edit-memo" maxLength={500} disabled={sharedTransferLocked} value={transferEditMemo}
              onChange={event => setTransferEditMemo(event.target.value)} />
          </Field>
          <Field id="transfer-edit-from-date" label="Sending posting date">
            <Input id="transfer-edit-from-date" type="date" required disabled={editedTransfer.fromLocked}
              value={editFromDate} onChange={event => setEditFromDate(event.target.value)} />
          </Field>
          <Field id="transfer-edit-to-date" label="Receiving posting date">
            <Input id="transfer-edit-to-date" type="date" required disabled={editedTransfer.toLocked}
              value={editToDate} onChange={event => setEditToDate(event.target.value)} />
          </Field>
          <label className="choice"><input type="checkbox" checked={editFromCleared} disabled={editedTransfer.fromLocked}
            onChange={event => setEditFromCleared(event.target.checked)} />Cleared in sending account</label>
          <label className="choice"><input type="checkbox" checked={editToCleared} disabled={editedTransfer.toLocked}
            onChange={event => setEditToCleared(event.target.checked)} />Cleared in receiving account</label>
          <div className="buttons">
            <Button type="submit" appearance="primary">{pending && <Spinner />}Save transfer</Button>
            <Button onClick={() => setEditingTransfer(null)}>Cancel edit</Button>
          </div>
        </fieldset>
      </form> : canAdd ? <form id="transfer-form" onSubmit={submitTransfer}>
        <fieldset className="form-grid" disabled={!connected || pending}>
          <Segments name="transfer-direction" label="Direction" value={transferDirection} select={setTransferDirection}
            options={[{ value: 'from', label: 'From this account' }, { value: 'to', label: 'To this account' }]} />
          <Field id="transfer-account" label="Other account">
            <Select id="transfer-account" required value={transferAccount} onChange={event => setTransferAccount(event.target.value)}>
              <option value="">Choose account</option>
              {otherAccounts.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
            </Select>
          </Field>
          <Field id="transfer-date" label="Transfer date">
            <Input id="transfer-date" type="date" required value={transferDate} onChange={event => setTransferDate(event.target.value)} />
          </Field>
          <Field id="transfer-amount" label={`Amount (${account!.currency})`}>
            <Input id="transfer-amount" required inputMode="decimal" value={transferAmount}
              onChange={event => setTransferAmount(event.target.value)} />
          </Field>
          <Field id="transfer-memo" label="Memo">
            <Input id="transfer-memo" maxLength={500} value={transferMemo} onChange={event => setTransferMemo(event.target.value)} />
          </Field>
          <Field id="transfer-from-date" label="Sending posting date (optional)">
            <Input id="transfer-from-date" type="date" value={fromDate} onChange={event => setFromDate(event.target.value)} />
          </Field>
          <Field id="transfer-to-date" label="Receiving posting date (optional)">
            <Input id="transfer-to-date" type="date" value={toDate} onChange={event => setToDate(event.target.value)} />
          </Field>
          <label className="choice"><input type="checkbox" checked={fromCleared}
            onChange={event => setFromCleared(event.target.checked)} />Cleared in sending account</label>
          <label className="choice"><input type="checkbox" checked={toCleared}
            onChange={event => setToCleared(event.target.checked)} />Cleared in receiving account</label>
          <Button type="submit" appearance="primary">{pending && <Spinner />}Create transfer</Button>
        </fieldset>
      </form> : <p className="muted">Add another account in the same currency before recording a transfer.</p>}
    </Card>}

    <Card title="Register entries">
      {data.entries.length === 0 ? <p className="muted">No entries yet for this account.</p>
        : <GridTable label={`Register for ${account!.name}`}
          columns={['Date', 'Payee', 'Memo', 'Amount', 'Status', 'Actions']}>
          {data.entries.map(entry => {
            const transferName = entry.transfer
              ? accountName(accounts.data, entry.transfer.fromAccountId === accountId
                ? entry.transfer.toAccountId : entry.transfer.fromAccountId)
              : null;
            return <tr key={entry.id}>
              <th scope="row">{entry.date}</th>
              <td>{entry.payee?.name ?? (entry.transfer ? `Transfer · ${transferName}` : null)}
                {entry.splits.length > 0 ? <details>
                  <summary>{entry.splits.length} split lines</summary>
                  <ul>{entry.splits.map(line => <li key={line.id}>
                    <span className="money">{money(line.amountCents, entry.currency)}</span>
                    {line.payee && <> · {line.payee.name}</>}
                    {line.category && <> · {line.category.name}</>}
                    {line.memo && <> · {line.memo}</>}
                  </li>)}</ul>
                </details> : !entry.payee && !entry.transfer && '—'}
              </td>
              <td>{entry.memo ?? (entry.kind === 'ADJUSTMENT' ? 'Reconciliation adjustment' : '—')}</td>
              <td className={entry.amountCents < 0 ? 'numeric negative' : 'numeric positive'}>
                {money(entry.amountCents, entry.currency)}
              </td>
              <td><div className="pills">
                {entry.locked && <Pill tone="idle">Locked</Pill>}
                {entry.kind === 'ADJUSTMENT' && <Pill tone="warn">Adjustment</Pill>}
                <Pill tone={entry.cleared ? 'ok' : 'pending'}>{entry.cleared ? 'Cleared' : 'Uncleared'}</Pill>
                {entry.transfer && <Pill tone="idle">Transfer</Pill>}
              </div></td>
              <td><div className="buttons">
                <Button disabled={!admin || !connected || pending
                  || (entry.transfer ? entry.transfer.fromLocked && entry.transfer.toLocked : entry.locked)}
                  onClick={() => beginEdit(entry)}>
                  {entry.transfer ? 'Edit transfer' : 'Edit'}
                </Button>
                <Button appearance="quiet" disabled={!admin || !connected || pending || entry.locked
                  || entry.transfer?.fromLocked || entry.transfer?.toLocked} onClick={() => setDeleting(entry)}>Delete</Button>
              </div></td>
            </tr>;
          })}
        </GridTable>}
    </Card>

    {admin && <Card title="Reconciliation">
      <div className="summary-grid">
        <form onSubmit={submitReconciliation}>
          <fieldset className="form-grid" disabled={!connected || pending}>
            <Field id="statement-date" label="Statement date">
              <Input id="statement-date" type="date" required value={statementDate}
                onChange={event => {
                  setStatementDate(event.target.value);
                  setMismatch(undefined);
                }} />
            </Field>
            <Field id="statement-balance" label={`Statement closing balance (${account!.currency})`}>
              <Input id="statement-balance" required inputMode="decimal" value={statementBalance}
                onChange={event => {
                  setStatementBalance(event.target.value);
                  setMismatch(undefined);
                }} />
            </Field>
            <Button type="submit" appearance="primary">{pending && <Spinner />}Reconcile</Button>
          </fieldset>
        </form>
        <div>
          <dl className="readout">
            <div><dt>Cleared through statement date</dt><dd className="money">{money(statementClearedCents, account!.currency)}</dd></div>
            <div><dt>Uncleared entries</dt><dd>{data.entries.filter(entry => !entry.cleared).length}</dd></div>
          </dl>
          <p className="muted">Reconciliation locks every cleared entry dated on or before the statement date. The cleared total must match the statement closing balance exactly.</p>
        </div>
      </div>
      {mismatch && <div className="mismatch">
        <Notice tone="error">
          Cleared entries total {money(mismatch.clearedBalanceCents, account!.currency)}; the statement is off by{' '}
          {money(mismatch.differenceCents, account!.currency)}. Post an explicit adjustment with a reason, then reconcile again.
        </Notice>
        <form onSubmit={postAdjustment}>
          <fieldset className="form-grid" disabled={!connected || pending}>
            <Field id="adjustment-amount" label={`Adjustment (${account!.currency})`}>
              <Input id="adjustment-amount" required inputMode="decimal" value={adjustmentAmount}
                onChange={event => setAdjustmentAmount(event.target.value)} />
            </Field>
            <Field id="adjustment-memo" label="Reason">
              <Input id="adjustment-memo" required maxLength={500} value={adjustmentMemo}
                onChange={event => setAdjustmentMemo(event.target.value)} />
            </Field>
            <Button type="submit" appearance="primary">{pending && <Spinner />}Post adjustment</Button>
          </fieldset>
        </form>
      </div>}
      {data.reconciliations.length > 0 && <GridTable label="Reconciliations"
        columns={['Statement date', 'Statement', 'Cleared then', 'Status', 'Locked', 'Actions']}>
        {data.reconciliations.map(record => <tr key={record.id}>
          <th scope="row">{record.statementDate}</th>
          <td className="numeric">{money(record.statementBalanceCents, account!.currency)}</td>
          <td className="numeric">{money(record.clearedBalanceCents, account!.currency)}</td>
          <td><Pill tone={record.status === 'LOCKED' ? 'ok' : 'idle'}>{record.status === 'LOCKED' ? 'Locked' : 'Reopened'}</Pill></td>
          <td className="numeric">{record.lockedEntryCount}</td>
          <td><Button disabled={!connected || pending || record.id !== latestLocked?.id}
            onClick={() => setReopening(record)}>Reopen</Button></td>
        </tr>)}
      </GridTable>}
      {data.reconciliations.length === 0 && <p className="muted">No reconciliations recorded for this account.</p>}
    </Card>}

    {deleting && <Confirm title={deleting.transfer ? 'Delete this transfer?' : 'Delete this entry?'}
      cancel={() => setDeleting(undefined)}>
      <p>{deleting.transfer
        ? 'Both sides of the transfer will be removed from their accounts.'
        : 'This entry will be removed from the register.'}</p>
      <div className="buttons">
        <Button onClick={() => setDeleting(undefined)}>Cancel</Button>
        <Button appearance="danger" disabled={!connected || pending} onClick={() => {
          const target = deleting;
          void act(target.transfer ? `/transfers/${target.transfer.id}` : `/transactions/${target.id}`,
            'DELETE', { version: target.transfer ? target.transfer.version : target.version },
            'Entry deleted.', () => setDeleting(undefined));
        }}>Delete</Button>
      </div>
    </Confirm>}

    {reopening && <Confirm title="Reopen this reconciliation?" cancel={() => setReopening(undefined)}>
      <p>Entries locked by the {reopening.statementDate} reconciliation will become editable. The record stays in the history as reopened.</p>
      <div className="buttons">
        <Button onClick={() => setReopening(undefined)}>Cancel</Button>
        <Button appearance="danger" disabled={!connected || pending} onClick={() => {
          const target = reopening;
          void act(`/reconciliations/${target.id}/reopen`, 'POST', { version: target.version }, 'Reconciliation reopened.', () => setReopening(undefined));
        }}>Reopen</Button>
      </div>
    </Confirm>}

    <p className="muted">Entries are always stored as integer {account!.currency} cents. A transfer updates both linked accounts in one database transaction.</p>
  </>;
}
