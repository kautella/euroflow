import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { describe, request, writeKey } from './client';
import type { Payee } from './client';
import { useConnection } from './connection';
import { Button, Card, Confirm, Field, GridTable, Heading, Input, Notice, Spinner, When } from './components';

export function Payees() {
  const { identity } = useConnection();
  return <PayeeList key={identity.session.id + ':' + identity.member.role} />;
}

function PayeeList() {
  const { identity, connected, run, notifyFailure } = useConnection();
  const admin = identity.member.role === 'ADMIN';
  const query = useQuery({
    queryKey: ['payees', identity.session.id],
    queryFn: () => request<Payee[]>('/payees', 'GET', undefined, identity.session.id),
    enabled: connected, networkMode: 'always', refetchInterval: 5000,
  });
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<Payee>();
  const [rename, setRename] = useState('');
  const [deleting, setDeleting] = useState<Payee>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'error' | 'notice' }>();
  useEffect(() => { if (query.error) notifyFailure(query.error); }, [query.error, notifyFailure]);

  async function act(action: () => Promise<unknown>, feedback: string, after?: () => void) {
    if (!connected || pending) return;
    setPending(true);
    setMessage(undefined);
    try {
      await run(action);
      after?.();
      setMessage({ text: feedback, tone: 'notice' });
      await query.refetch();
    } catch (error) {
      setMessage({ text: describe(error), tone: 'error' });
    } finally {
      setPending(false);
    }
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void act(() => request('/payees', 'POST', { name: name.trim() }, identity.session.id, writeKey()),
      'Payee added.', () => setName(''));
  }

  function beginRename(payee: Payee) {
    setEditing(payee);
    setRename(payee.name);
  }

  function saveRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    void act(() => request(`/payees/${editing.id}`, 'PATCH', { version: editing.version, name: rename.trim() },
      identity.session.id, writeKey()), 'Payee renamed.', () => setEditing(undefined));
  }

  return <>
    <Heading path="Payees" title="Payees" />
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    <Card title="Household payees">
      {query.error && <Notice tone="error">{describe(query.error)}</Notice>}
      {query.data && query.data.length === 0 && <p className="muted">No payees yet. Add the people and businesses that appear on entries.</p>}
      {query.data && query.data.length > 0 && <GridTable label="Household payees"
        columns={['Name', 'Updated (UTC)', ...(admin ? ['Actions'] : [])]}>
        {query.data.map(payee => <tr key={payee.id}>
          <th scope="row">{payee.name}</th>
          <td className="numeric"><When value={payee.updatedAt} /></td>
          {admin && <td><div className="buttons">
            <Button disabled={!connected || pending} onClick={() => beginRename(payee)}>Rename</Button>
            <Button appearance="quiet" disabled={!connected || pending} onClick={() => setDeleting(payee)}>Delete</Button>
          </div></td>}
        </tr>)}
      </GridTable>}
      {!query.data && !query.error && <p className="muted">{connected ? 'Loading payees…' : 'This tab has no payee data to show.'}</p>}
    </Card>
    {admin && <Card title="Add a payee">
      <form onSubmit={add}>
        <fieldset className="inline-form" disabled={!connected || pending}>
          <Field id="payee-name" label="Name">
            <Input id="payee-name" required maxLength={120} value={name} onChange={event => setName(event.target.value)} />
          </Field>
          <Button type="submit" appearance="primary">{pending && <Spinner />}Add payee</Button>
        </fieldset>
      </form>
    </Card>}
    {!admin && <Notice tone="warning">Members can view payees. Only administrators can add, rename or delete them.</Notice>}
    {editing && <Confirm title="Rename payee" cancel={() => setEditing(undefined)}>
      <form onSubmit={saveRename}>
        <Field id="payee-rename" label="Name">
          <Input id="payee-rename" required maxLength={120} value={rename} onChange={event => setRename(event.target.value)} />
        </Field>
        <div className="buttons">
          <Button onClick={() => setEditing(undefined)}>Cancel</Button>
          <Button type="submit" appearance="primary" disabled={!connected || pending || !rename.trim()}>Save name</Button>
        </div>
      </form>
    </Confirm>}
    {deleting && <Confirm title={`Delete ${deleting.name}?`} cancel={() => setDeleting(undefined)}>
      <p>Payees used by an entry or split cannot be deleted. Rename the payee instead if it should stay in history.</p>
      <div className="buttons">
        <Button onClick={() => setDeleting(undefined)}>Cancel</Button>
        <Button appearance="danger" disabled={!connected || pending} onClick={() => {
          const target = deleting;
          void act(() => request(`/payees/${target.id}`, 'DELETE', { version: target.version },
            identity.session.id, writeKey()), 'Payee deleted.', () => setDeleting(undefined));
        }}>Delete payee</Button>
      </div>
    </Confirm>}
  </>;
}
