import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { describe, request, RequestError, roles } from './client';
import type { Member, Role } from './client';
import { useConnection } from './connection';
import { Button, Card, Confirm, Field, GridTable, Heading, Input, Notice, Pill, Select, Spinner, When } from './components';

export function Household() {
  const { identity } = useConnection();
  return <Roster key={identity.session.id + ':' + identity.member.role} />;
}

function Roster() {
  const { identity, connected, run, check, notifyFailure } = useConnection();
  const admin = identity.member.role === 'ADMIN';
  const query = useQuery({
    queryKey: ['members', identity.session.id, identity.member.role],
    queryFn: () => request<Member[]>('/members', 'GET', undefined, identity.session.id),
    enabled: connected, networkMode: 'always', refetchInterval: 5000,
  });
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('MEMBER');
  const [target, setTarget] = useState<Member>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'error' | 'notice' }>();
  useEffect(() => { if (query.error) notifyFailure(query.error); }, [query.error, notifyFailure]);

  const rows = query.error instanceof RequestError && query.error.status < 500 ? undefined : query.data;
  const verifiedAdmins = rows?.filter(member => member.emailVerified && member.enabled && member.role === 'ADMIN');
  const lastAdminId = verifiedAdmins?.length === 1 ? verifiedAdmins[0].id : undefined;

  async function change(action: () => Promise<unknown>, feedback: string, completed?: () => void) {
    if (!connected || pending) return;
    setPending(true);
    setMessage(undefined);
    try {
      await run(action);
      completed?.();
      setMessage({ text: feedback, tone: 'notice' });
      await check();
      await query.refetch();
    } catch (error) {
      setTarget(undefined);
      setMessage({ text: describe(error), tone: 'error' });
    } finally { setPending(false); }
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void change(() => request('/members', 'POST', { email: email.trim(), role }, identity.session.id),
      'Member added. They can now request a sign-in code.', () => {
        setEmail('');
        setRole('MEMBER');
      });
  }

  return <>
    <Heading path="Household" title={identity.household} />
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    <Card title="Members">
      {query.error && !rows && <Notice tone="error">{describe(query.error)}</Notice>}
      {rows ? <GridTable label="Household members" columns={admin
        ? ['Email', 'Role', 'Access', 'Added (UTC)', 'Actions'] : ['Email', 'Role', 'Added (UTC)']}>
        {rows.map(member => {
          const blocked = !connected || pending || member.id === lastAdminId;
          return <tr key={member.id}>
            <th scope="row">{member.email}{member.id === identity.member.id && <small className="self">You</small>}</th>
            <td>{admin ? <Select value={member.role} disabled={blocked} aria-label={`Role for ${member.email}`}
              onChange={event => {
                const role = event.target.value;
                void change(() => request(`/members/${member.id}`, 'PATCH', { role }, identity.session.id), 'Role updated.');
              }}>
              <option value="MEMBER">Member</option><option value="ADMIN">Administrator</option>
            </Select> : roles[member.role]}</td>
            {admin && <td><Pill tone={member.enabled ? 'ok' : 'idle'}>{member.enabled ? 'Enabled' : 'Disabled'}</Pill></td>}
            <td className="numeric"><When value={member.createdAt} /></td>
            {admin && <td><Button disabled={blocked} onClick={() => setTarget(member)}
              aria-label={`${member.enabled ? 'Disable' : 'Restore'} access for ${member.email}`}>
              {member.enabled ? 'Disable' : 'Restore'}
            </Button></td>}
          </tr>;
        })}
      </GridTable> : !query.error && <p className="muted">{connected ? 'Loading members…' : 'This tab has no member data to show.'}</p>}
    </Card>
    {admin && lastAdminId && <p className="muted">Another enabled administrator must sign in once before the last verified administrator can be demoted or disabled.</p>}
    {admin && <Card title="Add a member">
      <p className="muted">Give someone access by email. They can sign in with a code sent to their inbox.</p>
      <form onSubmit={add}>
        <fieldset className="invite-form" disabled={!connected || pending}>
          <Field id="invite-email" label="Email address">
            <Input id="invite-email" type="email" required maxLength={254} value={email} onChange={event => setEmail(event.target.value)} />
          </Field>
          <Field id="invite-role" label="Role">
            <Select id="invite-role" value={role} onChange={event => setRole(event.target.value as Role)}>
              <option value="MEMBER">Member</option><option value="ADMIN">Administrator</option>
            </Select>
          </Field>
          <Button type="submit" appearance="primary">{pending && <Spinner />}Add member</Button>
        </fieldset>
      </form>
    </Card>}
    {target && <Confirm title={target.enabled ? 'Disable access?' : 'Restore access?'} cancel={() => setTarget(undefined)}>
      <p>{target.enabled
        ? `${target.email} will be signed out on every device.`
        : `${target.email} can request a new sign-in code.`}</p>
      <div className="buttons">
        <Button onClick={() => setTarget(undefined)}>Cancel</Button>
        <Button disabled={!connected || pending} appearance={target.enabled ? 'danger' : 'primary'} onClick={() => {
          void change(() => request(`/members/${target.id}`, 'PATCH', { enabled: !target.enabled }, identity.session.id),
            target.enabled ? 'Member access disabled.' : 'Member access restored.', () => setTarget(undefined));
        }}>{target.enabled ? 'Disable access' : 'Restore access'}</Button>
      </div>
    </Confirm>}
  </>;
}
