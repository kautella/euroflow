import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useConnection } from './connection';
import { Button, Card, Field, Heading, Input, Notice, Select } from './components';
import { describe, money, request } from './client';

type BankView = { configured: boolean; connections: { id: string; institution: string; countryCode: string; status: string; consentUntil: string; lastSyncAt: string | null; lastSyncStatus: string | null; lastSyncError: string | null; accounts: { providerAccountUid: string; displayName: string; currency: string; accountId: string | null; account: { id: string; name: string; currency: string } | null }[] }[] };
type Accounts = { id: string; name: string; currency: string }[];
function useWrite() {
  const { identity, run } = useConnection();
  const query = useQueryClient();
  const [error, setError] = useState('');
  async function mutate<T>(path: string, method: 'POST' | 'PUT' | 'DELETE', body: object, onSuccess?: (value: T) => void) {
    setError('');
    try {
      const result = await run(() => request<T>(path, method, body, identity.session.id, crypto.randomUUID()));
      await query.invalidateQueries();
      onSuccess?.(result);
    } catch (failure) {
      setError(describe(failure));
    }
  }
  return { mutate, error };
}
export function BanksPage() {
  const { identity, connected } = useConnection(); const { mutate, error } = useWrite(); const query = useQueryClient();
  const sessionId = identity?.session.id;
  const data = useQuery({ queryKey: ['banks', sessionId], queryFn: () => request<BankView>('/banks', 'GET', undefined, sessionId) });
  const institutions = useQuery({ queryKey: ['bank-institutions', sessionId], queryFn: () => request<{ name: string; country: string; maximum_consent_validity: number }[]>('/banks/aspsps', 'GET', undefined, sessionId), enabled: data.data?.configured === true });
  const accounts = useQuery({ queryKey: ['accounts', sessionId], queryFn: () => request<Accounts>('/accounts', 'GET', undefined, sessionId) });
  const [name, setName] = useState(''); const [country, setCountry] = useState('PT'); const [appId, setAppId] = useState(''); const [key, setKey] = useState('');
  const [mapValues, setMapValues] = useState<Record<string, string>>({});
  const [consentError, setConsentError] = useState(false);
  useEffect(() => {
    const token = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('consent');
    if (!token || !sessionId) return;
    window.history.replaceState(null, '', '/#/banks');
    if (!connected) { setConsentError(true); return; }
    void request('/banks/continue', 'POST', { token }, sessionId, crypto.randomUUID())
      .then(() => query.invalidateQueries({ queryKey: ['banks', sessionId] }))
      .catch(() => setConsentError(true));
  }, [sessionId, query, connected]);
  if (!data.data) return <><Heading path="Banks" title="Bank connections" />Loading connections…</>;
  return <fieldset disabled={!connected} aria-label="Bank connections"><Heading path="Banks" title="Bank connections" />
    {error && <Notice tone="error">{error}</Notice>}
    {consentError && <Notice tone="error">Bank consent could not be completed. This return link can be used only once. Choose the institution again and restart consent.</Notice>}
    {identity?.member.role === 'ADMIN' && <Card title="Enable Banking credentials"><p>Credentials are encrypted on this server and are never returned to this browser.</p><Field id="app-id" label="Application ID"><Input id="app-id" value={appId} onChange={e => setAppId(e.target.value)} autoComplete="off" /></Field><Field id="private-key" label="RSA private key (PEM)"><textarea id="private-key" className="entry" rows={5} value={key} onChange={e => setKey(e.target.value)} autoComplete="off" /></Field><Button appearance="primary" disabled={!appId || !key} onClick={() => void mutate('/banks/configuration', 'PUT', { applicationId: appId, privateKey: key }, () => { setKey(''); setAppId(''); })}>Save credentials</Button></Card>}
    {identity?.member.role === 'ADMIN' && data.data.configured && <Card title="Connect an institution"><Field id="country" label="Country"><Select id="country" value={country} onChange={e => { setCountry(e.target.value); setName(''); }}>{[...new Set(institutions.data?.map(item => item.country) ?? [])].sort().map(code => <option key={code} value={code}>{code}</option>)}</Select></Field><Field id="aspsp" label="Institution"><Select id="aspsp" value={name} onChange={e => setName(e.target.value)}><option value="">Choose an institution</option>{institutions.data?.filter(item => item.country === country).map(item => <option key={`${item.country}-${item.name}`} value={item.name}>{item.name}</option>)}</Select></Field><Button appearance="primary" disabled={!name} onClick={() => { setConsentError(false); void mutate<{ redirect: string }>('/banks/connect', 'POST', { name, country }, result => window.location.assign(result.redirect)); }}>{consentError ? 'Restart bank consent' : 'Continue to bank consent'}</Button></Card>}
    {data.data.connections.map(connection => <Card key={connection.id} title={connection.institution}><p>{connection.status} · consent through {new Date(connection.consentUntil).toISOString().slice(0, 10)} · last sync {connection.lastSyncAt ?? 'never'}{connection.lastSyncStatus ? ` · ${connection.lastSyncStatus}` : ''}{connection.lastSyncError ? ` · ${connection.lastSyncError}` : ''}</p>{identity?.member.role === 'ADMIN' && <><Button onClick={() => void mutate(`/banks/${connection.id}/sync`, 'POST', {})}>Sync now</Button>{connection.status === 'RENEWAL_REQUIRED' && <Button appearance="primary" onClick={() => void mutate<{ redirect: string }>('/banks/connect', 'POST', { name: connection.institution, country: connection.countryCode, connectionId: connection.id }, result => window.location.assign(result.redirect))}>Renew consent</Button>}</>}{connection.accounts.map(account => <div className="m4-row" key={account.providerAccountUid}><span>{account.displayName} · {account.currency}</span>{account.account ? <>{identity?.member.role === 'ADMIN' ? <><span>Mapped to {account.account.name}</span><Button onClick={() => void mutate('/banks/accounts/map', 'POST', { connectionId: connection.id, providerAccountUid: account.providerAccountUid, accountId: null })}>Unmap account</Button></> : <span>Mapped to {account.account.name}</span>}</> : identity?.member.role === 'ADMIN' ? <><Select aria-label={`Map ${account.displayName}`} value={mapValues[account.providerAccountUid] ?? ''} onChange={e => setMapValues({ ...mapValues, [account.providerAccountUid]: e.target.value })}><option value="">Choose ledger account</option>{accounts.data?.filter(a => a.currency === account.currency).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select><Button disabled={!mapValues[account.providerAccountUid]} onClick={() => void mutate('/banks/accounts/map', 'POST', { connectionId: connection.id, providerAccountUid: account.providerAccountUid, accountId: mapValues[account.providerAccountUid] })}>Map account</Button></> : <span>Administrator mapping required</span>}</div>)}</Card>)}
    <Card title="Imported activity"><Imports markReviewed={id => mutate(`/banks/imports/${id}/review`, 'POST', {})} /> </Card>
  </fieldset>;
}
function Imports({ markReviewed }: { markReviewed: (id: string) => Promise<void> }) {
  const { identity } = useConnection(); const [offset, setOffset] = useState(0); const [review, setReview] = useState(true);
  const items = useQuery({ queryKey: ['bank-imports', identity?.session.id, offset, review], queryFn: () => request<{ items: { id: string; status: string; issue: string | null; sourceDate: string | null; sourceDateRaw: string; signedAmountCents: number | null; amountCents: number | null; sourceAmount: string; currency: string | null; sourceCurrency: string; description: string; transactionId: string | null; connection: { institution: string } }[]; offset: number; total: number; hasMore: boolean }>(`/banks/imports?offset=${offset}${review ? '&review=needed' : ''}`, 'GET', undefined, identity?.session.id) });
  return <div><label><input type="checkbox" checked={review} onChange={event => { setReview(event.target.checked); setOffset(0); }} /> Show unresolved only</label>{items.data?.items.length ? items.data.items.map(item => <div className="m4-row" key={item.id}><span>{item.connection.institution} · {item.sourceDate?.slice(0, 10) || item.sourceDateRaw || 'Date unavailable'} · {item.signedAmountCents === null ? `${item.sourceAmount || 'Amount unavailable'} ${item.sourceCurrency}` : money(item.signedAmountCents, item.currency ?? item.sourceCurrency)} · {item.description} {item.issue ? `· ${item.issue}` : ''}</span><span>{item.status}{item.transactionId ? ` · ledger ${item.transactionId.slice(0, 8)}` : ''}</span>{identity?.member.role === 'ADMIN' && item.status !== 'REVIEWED' && <Button onClick={() => void markReviewed(item.id)}>Mark reviewed</Button>}</div>) : <p>No imported activity yet.</p>}<p>{items.data?.total ?? 0} records</p><Button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</Button><Button disabled={!items.data?.hasMore} onClick={() => setOffset(offset + 50)}>Next</Button></div>;
}
export function RecurringPage() {
  const { identity, connected } = useConnection(); const { mutate, error } = useWrite(); const sessionId = identity?.session.id; const query = useQuery({ queryKey: ['recurring', sessionId], queryFn: () => request<{ templates: { id: string; description: string; amountCents: number; frequency: string; nextDate: string; anchorDate: string }[]; occurrences: { templateId: string; dueDate: string; description: string; amountCents: number; currency: string; account: string }[] }>('/recurring', 'GET', undefined, sessionId) });
  const accounts = useQuery({ queryKey: ['accounts', sessionId], queryFn: () => request<Accounts>('/accounts', 'GET', undefined, sessionId) }); const [accountId, setAccountId] = useState(''); const [description, setDescription] = useState(''); const [amount, setAmount] = useState(''); const [nextDate, setNextDate] = useState(new Date().toISOString().slice(0, 10)); const [frequency, setFrequency] = useState('MONTHLY');
  return <fieldset disabled={!connected} aria-label="Recurring templates"><Heading path="Recurring" title="Recurring templates" />{error && <Notice tone="error">{error}</Notice>}{identity?.member.role === 'ADMIN' && <Card title="New template"><Field id="template-account" label="Account"><Select id="template-account" value={accountId} onChange={e => setAccountId(e.target.value)}><option value="">Choose account</option>{accounts.data?.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field><Field id="description" label="Description"><Input id="description" value={description} onChange={e => setDescription(e.target.value)} /></Field><Field id="amount" label="Amount in cents"><Input id="amount" type="number" value={amount} onChange={e => setAmount(e.target.value)} /></Field><Field id="frequency" label="Frequency"><Select id="frequency" value={frequency} onChange={e => setFrequency(e.target.value)}><option>WEEKLY</option><option>MONTHLY</option><option>YEARLY</option></Select></Field><Field id="next-date" label="First due date"><Input id="next-date" type="date" value={nextDate} onChange={e => setNextDate(e.target.value)} /></Field><Button appearance="primary" disabled={!accountId || !description || !amount} onClick={() => void mutate('/recurring', 'POST', { accountId, description, amountCents: Number(amount), frequency, nextDate }, () => { setDescription(''); setAmount(''); })}>Save template</Button></Card>}
    <Card title="Templates">{query.data?.templates.length ? query.data.templates.map(t => <div className="m4-row" key={t.id}><span>{t.description} · {money(t.amountCents)} · {t.frequency.toLowerCase()} · from {t.anchorDate.slice(0, 10)}</span>{identity?.member.role === 'ADMIN' && <Button onClick={() => void mutate(`/recurring/${t.id}`, 'DELETE', {})}>Remove template</Button>}</div>) : <p>No recurring templates.</p>}</Card><Card title="Upcoming occurrences"><p>Occurrences are previews. They create no ledger entry until an administrator confirms them.</p>{query.data?.occurrences.map(o => <div className="m4-row" key={`${o.templateId}-${o.dueDate}`}><span>{o.dueDate} · {o.description} · {money(o.amountCents, o.currency)} · {o.account}</span>{identity?.member.role === 'ADMIN' && <Button onClick={() => void mutate(`/recurring/${o.templateId}/occurrences/confirm`, 'POST', { dueDate: o.dueDate })}>Review and create entry</Button>}</div>)}</Card>
  </fieldset>;
}
