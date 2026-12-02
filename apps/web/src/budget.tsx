import { Fragment, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useConnection } from './connection';
import { Button, Card, Field, GridTable, Heading, Input, Notice, Select, Spinner } from './components';
import { describe, money, request, RequestError } from './client';
import type { Budget, BudgetActivity, BudgetCategory } from './client';

function currentMonth() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthOffset(month: string, offset: number) {
  const [year, value] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, value - 1 + offset, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

function centsInput(cents: number) {
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

function Summary({ label, cents, tone = '' }: { label: string; cents: number; tone?: string }) {
  return <div className="budget-summary" role="group" aria-label={label}><span className="path">{label}</span>
    <strong className={`money ${tone}`}>{money(cents)}</strong></div>;
}

export function BudgetPage() {
  const { identity, connected, writeLedger, notifyFailure } = useConnection();
  const session = identity.session.id;
  const admin = identity.member.role === 'ADMIN';
  const [month, setMonth] = useState(currentMonth);
  const [values, setValues] = useState<Record<string, string>>({});
  const [dirtyValues, setDirtyValues] = useState<Set<string>>(() => new Set());
  const [baseVersions, setBaseVersions] = useState<Record<string, number>>({});
  const [groupName, setGroupName] = useState('');
  const [categoryName, setCategoryName] = useState('');
  const [groupId, setGroupId] = useState('');
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'error' | 'notice' }>();
  const query = useQuery({
    queryKey: ['budget', session, month],
    queryFn: () => request<Budget>(`/budget/${month}`, 'GET', undefined, session),
    enabled: connected, networkMode: 'always', refetchInterval: 5000,
  });
  const data = query.data;
  useEffect(() => { if (query.error) notifyFailure(query.error); }, [query.error, notifyFailure]);
  useEffect(() => {
    if (!data) return;
    setValues(previous => {
      const next = { ...previous };
      data.groups.flatMap(group => group.categories).forEach(category => {
        const key = `${data.month}:${category.id}`;
        if (!dirtyValues.has(key)) next[key] = centsInput(category.assignedCents);
      });
      return next;
    });
    if (!groupId && data.groups[0]) setGroupId(data.groups[0].id);
  }, [data, dirtyValues, groupId]);

  async function mutate(path: string, method: 'POST' | 'PATCH', body: object, feedback: string,
    complete?: () => void) {
    if (!connected || pending) return;
    setPending(true);
    setMessage(undefined);
    try {
      await writeLedger(path, method, body);
      complete?.();
      setMessage({ text: feedback, tone: 'notice' });
      await query.refetch();
    } catch (error) {
      setMessage({ text: describe(error), tone: 'error' });
      if (error instanceof RequestError && error.reason === 'stale_record') await query.refetch();
    } finally { setPending(false); }
  }

  function createGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void mutate('/budget/groups', 'POST', { name: groupName }, 'Category group created.', () => setGroupName(''));
  }

  function createCategory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void mutate('/budget/categories', 'POST', { groupId, name: categoryName }, 'Category created.', () => setCategoryName(''));
  }

  function saveAssignment(category: BudgetCategory) {
    const key = `${month}:${category.id}`;
    const raw = values[key] ?? '0.00';
    const parsed = Number(raw.replace(',', '.'));
    if (!Number.isFinite(parsed) || !/^-?\d+(?:[.,]\d{1,2})?$/.test(raw.trim())) {
      setMessage({ text: 'Enter an amount with up to two decimal places.', tone: 'error' });
      return;
    }
    const amountCents = Math.round(parsed * 100);
    if (!Number.isSafeInteger(amountCents) || Math.abs(amountCents) > 2_147_483_647) {
      setMessage({ text: 'That amount is outside the supported range.', tone: 'error' });
      return;
    }
    void mutate(`/budget/assignments/${category.id}/${month}`, 'PATCH', {
      version: baseVersions[key] ?? category.assignmentVersion, amountCents,
    }, 'Monthly assignment saved.', () => {
      setDirtyValues(previous => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
      setBaseVersions(previous => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
    });
  }

  function reloadAssignment(category: BudgetCategory) {
    const key = `${month}:${category.id}`;
    setValues(previous => ({ ...previous, [key]: centsInput(category.assignedCents) }));
    setDirtyValues(previous => {
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
    setBaseVersions(previous => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
    setMessage({ text: 'Assignment draft reloaded from the server.', tone: 'notice' });
  }

  async function categorize(line: BudgetActivity, categoryId: string) {
    if (!data || !connected || pending || !admin) return;
    setPending(true);
    setMessage(undefined);
    try {
      const body = line.splitId === null
        ? { version: line.version, categoryId: categoryId || null }
        : { version: line.version, splits: data.activity.filter(item => item.entryId === line.entryId)
          .filter(item => item.splitId !== null).map(item => ({
            id: item.splitId!, categoryId: item.splitId === line.splitId ? categoryId || null : item.categoryId,
          })) };
      await writeLedger(`/transactions/${line.entryId}/categories`, 'PATCH', body);
      setMessage({ text: 'Transaction category updated.', tone: 'notice' });
      await query.refetch();
    } catch (error) { setMessage({ text: describe(error), tone: 'error' }); }
    finally { setPending(false); }
  }

  const date = data?.month ?? month;
  return <>
    <Heading path="Budget" title="Monthly envelopes" action={<div className="budget-month-control">
      <Button disabled={!data || month <= data.startMonth} aria-label="Previous month" onClick={() => setMonth(monthOffset(month, -1))}>←</Button>
      <Field id="budget-month" label="Month"><Input id="budget-month" type="month" min={data?.startMonth}
        value={month} onChange={event => event.target.value && setMonth(event.target.value)} /></Field>
      <Button aria-label="Next month" onClick={() => setMonth(monthOffset(month, 1))}>→</Button>
    </div>} />
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    {query.error && !data && <Notice tone="error">{describe(query.error)}</Notice>}
    {!data && !query.error && <p className="muted">{connected ? 'Loading budget…' : 'This tab has no budget data to show.'}</p>}
    {data && <>
      {!admin && <Notice tone="warning">Members can view the shared budget. Only administrators can edit assignments and categories.</Notice>}
      {!data.canAssign && <Notice tone="warning">This is a future month. Assignments open on {data.month}-01.</Notice>}
      <section className="budget-summaries" aria-label={`${date} budget totals`}>
        <Summary label="To assign" cents={data.toAssignCents} tone={data.toAssignCents < 0 ? 'negative' : 'positive'} />
        <Summary label="Assigned" cents={data.assignedCents} />
        <Summary label="Activity" cents={data.activityCents} tone={data.activityCents < 0 ? 'negative' : 'positive'} />
        <Summary label="Available in categories" cents={data.availableCents} tone={data.availableCents < 0 ? 'negative' : 'positive'} />
      </section>
      <p className="muted budget-note">The budget began in {data.startMonth}. Its opening amount includes every EUR ledger posting before that month; a transfer completed across the cutoff is listed as an opening settlement.</p>
      {data.overspendingCents > 0 && <Notice tone="warning">
        {money(data.overspendingCents)} of last month’s overspending was deducted from To assign this month:{' '}
        {data.overspendingByCategory.map((item, index) => <Fragment key={item.categoryId}>
          {index > 0 && ', '}{item.categoryName} {money(item.amountCents)}
        </Fragment>)}.
      </Notice>}
      {data.uncategorizedCents < 0 && <Notice tone="warning">
        Uncategorized spending of {money(data.uncategorizedCents)} is reducing To assign. Categorize it below to move the effect to an envelope.
      </Notice>}
      {admin && <Card title="Manage categories">
        <div className="budget-forms">
          <form onSubmit={createGroup} className="inline-form">
            <Field id="budget-group-name" label="New group"><Input id="budget-group-name" required maxLength={120}
              value={groupName} onChange={event => setGroupName(event.target.value)} /></Field>
            <Button type="submit" disabled={!connected || pending} appearance="primary">{pending && <Spinner />}Add group</Button>
          </form>
          <form onSubmit={createCategory} className="inline-form">
            <Field id="budget-category-group" label="Group"><Select id="budget-category-group" required value={groupId}
              onChange={event => setGroupId(event.target.value)}>
              {data.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
            </Select></Field>
            <Field id="budget-category-name" label="New category"><Input id="budget-category-name" required maxLength={120}
              value={categoryName} onChange={event => setCategoryName(event.target.value)} /></Field>
            <Button type="submit" disabled={!connected || pending || data.groups.length === 0} appearance="primary">{pending && <Spinner />}Add category</Button>
          </form>
        </div>
      </Card>}
      <Card title={`${data.month} category budget`}>
        {data.groups.length ? <GridTable label={`${data.month} category budget`} columns={[
          'Category', 'Assigned', 'Activity', 'Available', ...(admin ? ['Save'] : []),
        ]}>
          {data.groups.map(group => <Fragment key={group.id}>
            <tr className="budget-group-row"><th scope="row">{group.name}</th>
              <td className="numeric">{money(group.assignedCents)}</td>
              <td className="numeric">{money(group.activityCents)}</td>
              <td className={`numeric ${group.availableCents < 0 ? 'negative' : 'positive'}`}>{money(group.availableCents)}</td>
              {admin && <td />}
            </tr>
            {group.categories.map(category => <tr key={category.id}>
              <th scope="row" className="budget-category-name">{category.name}</th>
              {(() => {
                const key = `${month}:${category.id}`;
                const stale = dirtyValues.has(key) && baseVersions[key] !== undefined
                  && category.assignmentVersion !== baseVersions[key];
                return <>
              <td>{admin ? <Input aria-label={`Assigned to ${category.name}`} inputMode="decimal"
                disabled={!connected || pending || !data.canAssign}
                value={values[key] ?? centsInput(category.assignedCents)}
                onChange={event => {
                  setBaseVersions(previous => previous[key] === undefined
                    ? { ...previous, [key]: category.assignmentVersion } : previous);
                  setValues(previous => ({ ...previous, [key]: event.target.value }));
                  setDirtyValues(previous => new Set(previous).add(key));
                }} />
                : <div className="numeric">{money(category.assignedCents)}</div>}</td>
              <td className={`numeric ${category.activityCents < 0 ? 'negative' : 'positive'}`}>{money(category.activityCents)}</td>
              <td className={`numeric ${category.availableCents < 0 ? 'negative' : 'positive'}`}>{money(category.availableCents)}</td>
              {admin && <td><Button disabled={!connected || pending || !data.canAssign || stale}
                onClick={() => saveAssignment(category)}>Save</Button>
                {stale && <><span className="muted">Changed elsewhere.</span>{' '}
                  <Button appearance="quiet" disabled={!connected || pending}
                    onClick={() => reloadAssignment(category)}>Reload latest</Button></>}</td>}
                </>;
              })()}
            </tr>)}
          </Fragment>)}
        </GridTable> : <p className="muted">Add a category group and categories to start assigning money.</p>}
      </Card>
      <Card title={`${data.month} linked activity`}>
        <p className="muted">Income left uncategorized increases To assign. Categorized positive entries return money to that category.</p>
        {data.activity.length ? <GridTable label={`${data.month} transaction activity`} columns={[
          'Date', 'Description', 'Account', 'Amount', 'Category', 'Status',
        ]}>
          {data.activity.map(line => <tr key={`${line.entryId}:${line.splitId ?? 'entry'}`}>
            <th scope="row">{line.date}</th>
            <td>{line.description}{line.memo && line.description !== line.memo ? <small className="budget-activity-memo">{line.memo}</small> : null}</td>
            <td>{line.account}</td>
            <td className={`numeric ${line.amountCents < 0 ? 'negative' : 'positive'}`}>{money(line.amountCents)}</td>
            <td>{line.openingSettlement ? 'Opening settlement' : admin ? <Select aria-label={`Category for ${line.description}`} disabled={!connected || pending}
              value={line.categoryId ?? ''} onChange={event => void categorize(line, event.target.value)}>
              <option value="">Uncategorized</option>
              {data.groups.map(group => <optgroup key={group.id} label={group.name}>
                {group.categories.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
              </optgroup>)}
            </Select> : line.categoryName ?? 'Uncategorized'}</td>
            <td>{line.openingSettlement ? 'Transfer across budget start' : line.locked ? 'Reconciled · category can be changed' : 'Open'}</td>
          </tr>)}
        </GridTable> : <p className="muted">No linked ledger activity for this month.</p>}
      </Card>
    </>}
  </>;
}
