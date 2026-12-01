import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { describe, request, RequestError } from './client';
import type { Session } from './client';
import { useConnection } from './connection';
import { Button, Card, GridTable, Heading, Notice, Pill, When } from './components';

export function Sessions() {
  const { identity, connected, notifyFailure, run, signOut } = useConnection();
  const query = useQuery({
    queryKey: ['sessions', identity.session.id],
    queryFn: () => request<Session[]>('/sessions', 'GET', undefined, identity.session.id),
    enabled: connected, networkMode: 'always', refetchInterval: 5000,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { if (query.error) notifyFailure(query.error); }, [query.error, notifyFailure]);
  const rows = query.error instanceof RequestError && query.error.status === 401 ? undefined : query.data;

  async function revoke(session: Session) {
    setBusy(true);
    setError('');
    try {
      if (session.current) await signOut();
      else {
        await run(() => request(`/sessions/${session.id}`, 'DELETE', undefined, identity.session.id));
        await query.refetch();
      }
    } catch (error) { setError(describe(error)); } finally { setBusy(false); }
  }

  return <>
    <Heading path="Sessions" title="Sessions" />
    {error && <Notice tone="error">{error}</Notice>}
    <Card title="Signed-in devices">
      <p className="muted">End a session to require a new email code on that device.</p>
      {query.error && !rows && <Notice tone="error">{describe(query.error)}</Notice>}
      {rows ? <GridTable label="Your sessions" columns={['Session', 'Started (UTC)', 'Expires (UTC)', 'Action']}>
        {rows.map(session => <tr key={session.id}>
          <th scope="row">{session.current ? <Pill tone="ok">This device</Pill> : <span className="numeric">{session.id.slice(0, 8)}</span>}</th>
          <td className="numeric"><When value={session.issuedAt} /></td>
          <td className="numeric"><When value={session.expiresAt} /></td>
          <td><Button disabled={!connected || busy} onClick={() => void revoke(session)}
            aria-label={session.current ? 'Sign out this device' : `Revoke session ${session.id.slice(0, 8)}`}>
            {session.current ? 'Sign out' : 'Revoke'}
          </Button></td>
        </tr>)}
      </GridTable> : !query.error && <p className="muted">{connected ? 'Loading sessions…' : 'This tab has no session data to show.'}</p>}
    </Card>
  </>;
}
