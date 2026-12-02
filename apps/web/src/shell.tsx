import { useCallback, useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Outlet } from '@tanstack/react-router';
import { createLedgerWriter, describe, linkFailed, request, RequestError, roles, sessionRejected } from './client';
import type { AccessState } from './client';
import { ConnectionContext, useConnection } from './connection';
import { Enrollment } from './enrollment';
import { Brand, Button, Card, Heading, Notice, Pill, Readout, Spinner, When } from './components';

function Clock() {
  const [now, setNow] = useState(() => new Date().toISOString());
  useEffect(() => {
    const clock = setInterval(() => setNow(new Date().toISOString()), 1000);
    return () => clearInterval(clock);
  }, []);
  return <When value={now} zone />;
}

export function Shell() {
  const queryClient = useQueryClient();
  const access = useQuery({
    queryKey: ['access'], queryFn: () => request<AccessState>('/access'),
    networkMode: 'always', refetchInterval: 5000,
  });
  const { refetch } = access;
  const [ledgerWriter] = useState(createLedgerWriter);
  const [pendingLedgerActors, setPendingLedgerActors] = useState(() => new Set<string>());
  const [retryingLedger, setRetryingLedger] = useState(false);
  const [retryMessage, setRetryMessage] = useState<{ session: string; text: string; tone: 'error' | 'notice' }>();
  const [lostAt, setLostAt] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState('');
  const connected = access.isSuccess && access.dataUpdatedAt >= lostAt;
  const state = access.data;
  const identity = state?.identity;
  const sessionId = identity?.session.id;

  const notifyFailure = useCallback((failure: unknown) => {
    if (linkFailed(failure)) setLostAt(Date.now());
    if (sessionRejected(failure, sessionId)) {
      // The server rejected this session: drop the signed-in view and its private
      // cache now, even if the follow-up status check cannot reach the server.
      queryClient.removeQueries({ predicate: query =>
        ['members', 'sessions', 'accounts', 'account', 'payees', 'budget', 'banks', 'bank-institutions', 'bank-imports', 'recurring'].includes(String(query.queryKey[0])) });
      queryClient.setQueryData<AccessState>(['access'], previous => previous && {
        ...previous, phase: 'login', identity: null, setupAvailable: false,
      });
    }
    if (failure instanceof RequestError
      && (failure.status === 401 || failure.status === 403 || failure.reason === 'session_mismatch')) void refetch();
  }, [queryClient, refetch, sessionId]);

  useEffect(() => {
    const probe = () => { void refetch(); };
    window.addEventListener('online', probe);
    window.addEventListener('offline', probe);
    return () => {
      window.removeEventListener('online', probe);
      window.removeEventListener('offline', probe);
    };
  }, [refetch]);

  useEffect(() => {
    const memberId = identity?.member.id;
    if (!memberId) return;
    const pending = ledgerWriter.hasPending(memberId);
    setPendingLedgerActors(previous => {
      const next = new Set(previous);
      if (pending) next.add(memberId);
      else next.delete(memberId);
      return next;
    });
  }, [identity?.member.id, ledgerWriter]);

  useEffect(() => {
    queryClient.removeQueries({ predicate: query =>
      ['members', 'sessions', 'accounts', 'account', 'payees', 'budget', 'banks', 'bank-institutions', 'bank-imports', 'recurring'].includes(String(query.queryKey[0]))
      && query.queryKey[1] !== sessionId });
    setSignOutError('');
  }, [queryClient, sessionId]);

  async function run<T>(action: () => Promise<T>) {
    if (!connected) throw new Error('Read-only');
    try {
      return await action();
    } catch (failure) {
      notifyFailure(failure);
      throw failure;
    }
  }

  if (!state || !identity || !sessionId) {
    return <Enrollment key={state?.phase} state={state} connected={connected}
      checking={!state && access.isFetching} check={refetch} run={run} />;
  }

  const actor = { memberId: identity.member.id, sessionId };

  function updatePendingLedger() {
    const pending = ledgerWriter.hasPending(actor.memberId);
    setPendingLedgerActors(previous => {
      const next = new Set(previous);
      if (pending) next.add(actor.memberId);
      else next.delete(actor.memberId);
      return next;
    });
  }

  async function writeLedger(path: string, method: 'POST' | 'PATCH' | 'DELETE', body: object,
    onRetryConfirmed?: () => void) {
    setRetryMessage(undefined);
    try {
      await run(() => ledgerWriter.write(path, method, body, actor, onRetryConfirmed));
      await queryClient.invalidateQueries({ predicate: query =>
        String(query.queryKey[0]) === 'budget' && query.queryKey[1] === sessionId });
    } finally {
      updatePendingLedger();
    }
  }

  async function retryLedger() {
    setRetryingLedger(true);
    try {
      if (!await run(() => ledgerWriter.retry(actor))) return;
      setRetryMessage({ session: actor.sessionId, text: 'Previous ledger write confirmed.', tone: 'notice' });
      await queryClient.invalidateQueries({ predicate: query =>
        ['accounts', 'account', 'payees', 'budget'].includes(String(query.queryKey[0])) && query.queryKey[1] === sessionId });
    } catch (error) {
      setRetryMessage({ session: actor.sessionId, text: describe(error), tone: 'error' });
    } finally {
      updatePendingLedger();
      setRetryingLedger(false);
    }
  }

  async function signOut() {
    await run(() => request(`/sessions/${sessionId}`, 'DELETE', undefined, sessionId));
    await queryClient.resetQueries({ queryKey: ['access'], exact: true });
  }

  return <ConnectionContext value={{
    identity, connected, lastResponse: state.serverTime, check: refetch, run, writeLedger, signOut, notifyFailure,
  }}>
    <a className="skip" href="#content" onClick={event => {
      event.preventDefault();
      document.getElementById('content')?.focus();
    }}>Skip to content</a>
    <div className="terminal-bar">
      <span className="endpoint">EUROFLOW / {window.location.host}</span>
      <span role="status"><Pill tone={connected ? 'ok' : 'warn'}>{connected ? 'LAN connected' : 'Offline · read-only'}</Pill></span>
      <span className="clock"><Clock /></span>
    </div>
    <div className="workspace">
      <aside className="sidebar">
        <header className="sidebar-title"><Brand /><p>{identity.household}</p></header>
        <nav aria-label="Main navigation">
          <Link to="/" activeOptions={{ exact: true }}>Status</Link>
          <Link to="/budget">Budget</Link>
          <Link to="/banks">Banks</Link>
          <Link to="/recurring">Recurring</Link>
          <Link to="/insights">AI insights</Link>
          <Link to="/accounts">Accounts</Link>
          <Link to="/payees">Payees</Link>
          <Link to="/household">Household</Link>
          <Link to="/sessions">Sessions</Link>
        </nav>
        <div className="sidebar-account">
          <span className="path">Signed in</span>
          <span>{identity.member.email}</span>
          <span>{roles[identity.member.role]}</span>
          <Button disabled={!connected || signingOut} onClick={async () => {
            setSigningOut(true);
            setSignOutError('');
            try { await signOut(); } catch (error) { setSignOutError(describe(error)); } finally { setSigningOut(false); }
          }}>{signingOut && <Spinner />}Sign out</Button>
        </div>
      </aside>
      <main className="content" id="content" tabIndex={-1}>
        {!connected && <Notice tone="warning">Offline · read-only. You can view information already loaded in this tab. Reconnect to the home server to make changes.</Notice>}
        {identity.member.role === 'ADMIN' && pendingLedgerActors.has(actor.memberId) && <Notice tone="warning">
          The previous ledger write has an unknown outcome.{' '}
          <Button disabled={!connected || retryingLedger} onClick={retryLedger}>Retry previous write</Button>
        </Notice>}
        {retryMessage?.session === sessionId && <Notice tone={retryMessage.tone}>{retryMessage.text}</Notice>}
        {signOutError && <Notice tone="error">{signOutError}</Notice>}
        <Outlet />
      </main>
    </div>
  </ConnectionContext>;
}

export function Status() {
  const { connected, identity, lastResponse, check } = useConnection();
  const [checking, setChecking] = useState(false);
  return <>
    <Heading path="Status" title="Home server" action={<Button disabled={checking} onClick={async () => {
      setChecking(true);
      try { await check(); } finally { setChecking(false); }
    }}>{checking && <Spinner />}Check connection</Button>} />
    <div className="status-cards">
      <Card title="Connection">
        <dl className="readout">
          <Readout label="Access">{connected ? 'LAN connected' : 'Read-only'}</Readout>
          <Readout label="Host">{window.location.host}</Readout>
          <Readout label="Last response"><When value={lastResponse} zone /></Readout>
        </dl>
      </Card>
      <Card title="Current session">
        <dl className="readout">
          <Readout label="Household">{identity.household}</Readout>
          <Readout label="Role">{roles[identity.member.role]}</Readout>
          <Readout label="Expires"><When value={identity.session.expiresAt} zone /></Readout>
        </dl>
      </Card>
    </div>
  </>;
}
