import { useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useConnection } from './connection';
import { Button, Card, Confirm, Field, Heading, Input, Notice, Pill } from './components';
import { describe, money, request } from './client';
import type { Budget } from './client';

type AiConfig = { configured: boolean; provider: string | null; model: string | null; credentialStored: boolean };
type Proposal = {
  id: string; transactionId: string; transactionVersion: number; categoryId: string; reason: string;
  confidence: number; provider: string; model: string; status: string;
  proposer: { email: string };
  category: { id: string; name: string; group: { name: string } };
  transaction: { id: string; version: number; date: string; amountCents: number; currency: string;
    payeeId: string | null; payee: { id: string; name: string } | null; memo: string | null; category: { id: string; name: string } | null };
};
type ProposalPage = { proposals: Proposal[]; nextCursor: string | null; total: number; pendingCount: number };
type AiRule = { id: string; payee: { name: string } | null; matchMemo: string | null;
  category: { name: string; group: { name: string } }; creator: { email: string }; updatedAt: string };
type Preview<T> = { confirmationId: string; provider: string; model: string; expiresAt: string; sent: T };

function monthNow() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}
function send<T>(path: string, method: string, body: object, sessionId: string, timeoutMs = 8000) {
  return request<T>(path, method, body, sessionId, crypto.randomUUID(), timeoutMs);
}
function proposalQuery(status: 'pending' | 'history', cursor?: string) {
  return `/ai/proposals?status=${status}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
}

export function AiPage() {
  const { identity, connected, notifyFailure } = useConnection();
  const queryClient = useQueryClient();
  const session = identity.session.id;
  const admin = identity.member.role === 'ADMIN';
  const [month, setMonth] = useState(monthNow);
  const [selected, setSelected] = useState<string[]>([]);
  const [prompt, setPrompt] = useState('');
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [answer, setAnswer] = useState('');
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [ruleTarget, setRuleTarget] = useState<Proposal>();
  const [explanationPreview, setExplanationPreview] = useState<Preview<{ prompt: string; transactions: object[] }>>();
  const [proposalPreview, setProposalPreview] = useState<Preview<{ transactions: object[]; allowedCategories: object[] }>>();
  const [explanationConsent, setExplanationConsent] = useState(false);
  const [proposalConsent, setProposalConsent] = useState(false);
  const [explanationSource, setExplanationSource] = useState('');
  const [proposalSource, setProposalSource] = useState('');
  const config = useQuery({ queryKey: ['ai-config', session], queryFn: () => request<AiConfig>('/ai/config', 'GET', undefined, session), enabled: connected });
  const budget = useQuery({ queryKey: ['budget', session, month], queryFn: () => request<Budget>(`/budget/${month}`, 'GET', undefined, session), enabled: connected && config.data?.configured });
  const pendingPages = useInfiniteQuery({ queryKey: ['ai-proposals', session, 'pending'],
    queryFn: ({ pageParam }) => request<ProposalPage>(proposalQuery('pending', pageParam ?? undefined), 'GET', undefined, session),
    initialPageParam: null as string | null, getNextPageParam: page => page.nextCursor ?? undefined, enabled: connected });
  const historyPages = useInfiniteQuery({ queryKey: ['ai-proposals', session, 'history'],
    queryFn: ({ pageParam }) => request<ProposalPage>(proposalQuery('history', pageParam ?? undefined), 'GET', undefined, session),
    initialPageParam: null as string | null, getNextPageParam: page => page.nextCursor ?? undefined, enabled: connected });
  const rules = useQuery({ queryKey: ['ai-rules', session], queryFn: () => request<{ rules: AiRule[] }>('/ai/rules', 'GET', undefined, session), enabled: connected });
  const uncategorized = (budget.data?.activity ?? []).filter(row => !row.categoryId && !row.openingSettlement && !row.locked && !row.splitId);
  const pending = pendingPages.data?.pages.flatMap(page => page.proposals) ?? [];
  const history = historyPages.data?.pages.flatMap(page => page.proposals) ?? [];
  const pendingCount = pendingPages.data?.pages[0]?.pendingCount ?? 0;
  const currentExplanationSource = JSON.stringify({ transactionIds: selected, prompt: prompt.trim() });
  const currentProposalSource = JSON.stringify({ transactionIds: selected });
  const explanationIsFresh = !!explanationPreview && explanationSource === currentExplanationSource;
  const proposalIsFresh = !!proposalPreview && proposalSource === currentProposalSource;

  async function act(action: () => Promise<unknown>, message: string) {
    setBusy(true); setNotice(undefined);
    try { await action(); setNotice({ text: message }); }
    catch (error) { notifyFailure(error); setNotice({ text: describe(error), error: true }); }
    finally { setBusy(false); }
  }
  async function saveConfig(event: React.FormEvent) {
    event.preventDefault();
    await act(async () => {
      await send('/ai/config', 'PUT', { provider, model: model.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }, session);
      setApiKey(''); await queryClient.invalidateQueries({ queryKey: ['ai-config', session] });
    }, 'OpenAI configuration saved.');
  }
  async function disable() {
    await act(async () => { await send('/ai/config', 'DELETE', {}, session); await queryClient.invalidateQueries({ queryKey: ['ai-config', session] }); }, 'AI assistance disabled and credential removed.');
  }
  async function prepareExplanation() {
    await act(async () => {
      const preview = await send<Preview<{ prompt: string; transactions: object[] }>>('/ai/explanations/preview', 'POST', {
        prompt: prompt.trim(), transactionIds: selected,
      }, session);
      setExplanationPreview(preview); setExplanationSource(currentExplanationSource); setExplanationConsent(false); setAnswer('');
    }, 'Review the exact explanation context before sending.');
  }
  async function explain() {
    if (!explanationPreview || !explanationIsFresh) return;
    setBusy(true); setNotice(undefined); setAnswer('');
    try {
      const result = await send<{ answer: string }>('/ai/explanations', 'POST', {
        confirmationId: explanationPreview.confirmationId, sendContext: true,
      }, session, 35_000);
      setAnswer(result.answer); setExplanationPreview(undefined); setExplanationConsent(false);
    } catch (error) { notifyFailure(error); setNotice({ text: describe(error), error: true }); }
    finally { setBusy(false); }
  }
  async function prepareSuggestions() {
    await act(async () => {
      const preview = await send<Preview<{ transactions: object[]; allowedCategories: object[] }>>('/ai/proposals/preview', 'POST', {
        transactionIds: selected,
      }, session);
      setProposalPreview(preview); setProposalSource(currentProposalSource); setProposalConsent(false);
    }, 'Review the exact category context before sending.');
  }
  async function suggest() {
    if (!proposalPreview || !proposalIsFresh) return;
    await act(async () => {
      await send('/ai/proposals', 'POST', { confirmationId: proposalPreview.confirmationId, sendContext: true }, session, 35_000);
      await queryClient.invalidateQueries({ queryKey: ['ai-proposals', session, 'pending'] });
      setProposalPreview(undefined); setProposalConsent(false);
    }, 'Suggestions saved for review. No categories have changed.');
  }
  async function review(item: Proposal, action: 'accept' | 'reject' | 'rule') {
    await act(async () => {
      const matcher = item.transaction.payeeId
        ? { payeeId: item.transaction.payeeId }
        : { matchMemo: item.transaction.memo?.trim() ?? '' };
      await send(`/ai/proposals/${item.id}/${action}`, 'POST', action === 'accept' ? { version: item.transaction.version }
        : action === 'rule' ? { confirmed: true, categoryId: item.categoryId, transactionVersion: item.transaction.version, ...matcher } : {}, session);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['ai-proposals', session] }),
        queryClient.invalidateQueries({ queryKey: ['ai-rules', session] }),
        queryClient.invalidateQueries({ queryKey: ['budget', session] }),
      ]);
    }, action === 'accept' ? 'Category updated after your confirmation.' : action === 'rule'
      ? 'Rule saved for future transactions only.' : 'Suggestion dismissed.');
  }
  function loadMore(button: 'pending' | 'history') {
    const query = button === 'pending' ? pendingPages : historyPages;
    void query.fetchNextPage();
  }

  return <main>
    <Heading path="Insights" title="AI assistance" />
    {notice && <Notice tone={notice.error ? 'error' : 'notice'}>{notice.text}</Notice>}
    {admin && <Card title="Provider configuration">
      <p className="muted">OpenAI Responses API is the only supported provider in this milestone. AI starts disabled. The key stays encrypted on this server and is never returned to the browser. Requests go only to api.openai.com after an administrator configures OpenAI and you confirm a reviewed preview.</p>
      <p><Pill tone={config.data?.configured ? 'ok' : 'idle'}>{config.data?.configured ? 'Configured' : 'Off'}</Pill>{config.data?.model ? ` · OpenAI · ${config.data.model}` : ''}{config.data?.credentialStored ? ' · API key stored' : ''}</p>
      <form onSubmit={saveConfig}>
        <Field id="ai-provider" label="Provider (OpenAI is supported)"><select id="ai-provider" required value={provider} onChange={event => setProvider(event.target.value)}>
          <option value="">Choose a supported provider</option><option value="openai">OpenAI</option>
        </select></Field>
        <Field id="ai-model" label="OpenAI model ID"><Input id="ai-model" required maxLength={120} value={model || config.data?.model || ''} onChange={event => setModel(event.target.value)} placeholder="Choose a model available to your API key" /></Field>
        <Field id="ai-key" label={config.data?.credentialStored ? 'Replace API key (leave empty to keep current)' : 'OpenAI API key'}><Input id="ai-key" type="password" autoComplete="new-password" value={apiKey} onChange={event => setApiKey(event.target.value)} /></Field>
        <Button type="submit" appearance="primary" disabled={!connected || busy || !provider || (!apiKey.trim() && !config.data?.credentialStored)}>Save configuration</Button>
        {config.data?.configured && <Button disabled={!connected || busy} onClick={() => void disable()}>Disable and remove key</Button>}
      </form>
    </Card>}
    {!config.data?.configured && <Notice tone="notice">AI is disabled. No prompt or household financial data is sent anywhere until an administrator configures the supported provider.</Notice>}
    {config.data?.configured && <Card title="Ask about selected activity">
      <p className="muted">Select up to 10 uncategorized transactions. Preparing a preview stays local to this server. Only a fresh preview you confirm is sent to OpenAI.</p>
      <Field id="ai-month" label="Activity month"><Input id="ai-month" type="month" value={month} onChange={event => { setMonth(event.target.value); setSelected([]); }} /></Field>
      {uncategorized.length ? <div className="ai-activity">{uncategorized.map(row => <label key={`${row.entryId}-${row.splitId ?? ''}`}>
        <input type="checkbox" checked={selected.includes(row.entryId)} disabled={busy || (!selected.includes(row.entryId) && selected.length >= 10)}
          onChange={event => setSelected(value => event.target.checked ? [...value, row.entryId] : value.filter(id => id !== row.entryId))} />
        <span>{row.date} · {row.payee ?? row.description} · {money(row.amountCents)} · {row.account} · {row.memo ?? 'No memo'}</span>
      </label>)}</div> : <p>No uncategorized activity in this month.</p>}
      <Field id="ai-prompt" label="Question"><Input id="ai-prompt" maxLength={500} value={prompt} onChange={event => setPrompt(event.target.value)} placeholder="For example: What stands out in this spending?" /></Field>
      <div className="buttons"><Button disabled={!connected || busy || !selected.length || !prompt.trim()} onClick={() => void prepareExplanation()}>Prepare explanation preview</Button>
        <Button disabled={!connected || busy || !selected.length} onClick={() => void prepareSuggestions()}>Prepare category preview</Button></div>
      {explanationPreview && <section className="ai-disclosure"><h3>Explanation preview · {explanationPreview.provider} · {explanationPreview.model}</h3>
        <pre>{JSON.stringify(explanationPreview.sent, null, 2)}</pre>
        {!explanationIsFresh && <Notice tone="error">The question or selection changed. Prepare a new preview before sending.</Notice>}
        <label className="choice"><input type="checkbox" checked={explanationConsent} onChange={event => setExplanationConsent(event.target.checked)} />I reviewed this exact context and want to send it to OpenAI.</label>
        <Button appearance="primary" disabled={!connected || busy || !explanationConsent || !explanationIsFresh} onClick={() => void explain()}>Confirm and send question</Button>
      </section>}
      {proposalPreview && <section className="ai-disclosure"><h3>Category preview · {proposalPreview.provider} · {proposalPreview.model}</h3>
        <pre>{JSON.stringify(proposalPreview.sent, null, 2)}</pre>
        {!proposalIsFresh && <Notice tone="error">The selection changed. Prepare a new preview before sending.</Notice>}
        <label className="choice"><input type="checkbox" checked={proposalConsent} onChange={event => setProposalConsent(event.target.checked)} />I reviewed this exact context and want to send it to OpenAI.</label>
        <Button appearance="primary" disabled={!connected || busy || !proposalConsent || !proposalIsFresh} onClick={() => void suggest()}>Confirm and suggest categories</Button>
      </section>}
      {answer && <Card title="Explanation"><p className="ai-answer">{answer}</p><p className="muted">Generated by OpenAI {config.data.model}. Verify this explanation against your records.</p></Card>}
    </Card>}
    <Card title={`Category proposals · ${pendingCount} awaiting review`}>
      <p className="muted">Local proposals remain reviewable even when provider calls are off. Every proposal shows its source, confidence and reason. Accepting changes one transaction category through the administrator ledger boundary. Saving a rule is a separate confirmation and applies only to future transactions.</p>
      {pending.length ? pending.map(item => <article className="ai-proposal" key={item.id}>
        <div><strong>{item.transaction.date} · {item.transaction.payee?.name ?? item.transaction.memo ?? 'Transaction'}</strong>
          <p>{money(item.transaction.amountCents, item.transaction.currency)} · Proposed: {item.category.group.name} / {item.category.name} · {item.confidence}% confidence</p>
          <p>{item.reason}</p><p className="muted">{item.provider} · {item.model} · proposed by {item.proposer.email} · {item.status.toLowerCase()}</p></div>
        <div className="buttons"><Button disabled={!connected || busy || !admin} appearance="primary" onClick={() => void review(item, 'accept')}>Confirm category</Button>
          <Button disabled={!connected || busy} onClick={() => void review(item, 'reject')}>Dismiss</Button></div>
        {(item.transaction.payee || item.transaction.memo) && admin && <Button disabled={!connected || busy} onClick={() => setRuleTarget(item)}>Save future rule</Button>}
      </article>) : <p>No pending category proposals.</p>}
      {pendingPages.hasNextPage && <Button disabled={pendingPages.isFetchingNextPage} onClick={() => loadMore('pending')}>Load more pending proposals</Button>}
    </Card>
    <Card title="Proposal history">
      {history.length ? history.map(item => <article className="ai-proposal" key={item.id}>
        <div><strong>{item.transaction.date} · {item.transaction.payee?.name ?? item.transaction.memo ?? 'Transaction'}</strong>
          <p>{money(item.transaction.amountCents, item.transaction.currency)} · {item.category.group.name} / {item.category.name}</p>
          <p>{item.reason}</p><p className="muted">{item.provider} · {item.model} · proposed by {item.proposer.email} · {item.status.toLowerCase()}</p></div>
      </article>) : <p>No reviewed proposals yet.</p>}
      {historyPages.hasNextPage && <Button disabled={historyPages.isFetchingNextPage} onClick={() => loadMore('history')}>Load more history</Button>}
    </Card>
    <Card title="Future category rules">
      <p className="muted">Rules are exact matches and apply only when new transactions are created or imported. Existing entries are never changed by a rule.</p>
      {rules.data?.rules.length ? rules.data.rules.map(rule => <div className="ai-proposal" key={rule.id}>
        <div><strong>{rule.payee ? `Payee exactly ${rule.payee.name}` : `Memo exactly ${rule.matchMemo}`}</strong>
          <p>{rule.category.group.name} / {rule.category.name}</p><p className="muted">Created by {rule.creator.email} · last updated {new Date(rule.updatedAt).toISOString()}</p></div>
        {admin && <Button disabled={!connected || busy} onClick={() => void act(async () => {
          await send(`/ai/rules/${rule.id}`, 'DELETE', {}, session);
          await queryClient.invalidateQueries({ queryKey: ['ai-rules', session] });
        }, 'Future category rule removed.')}>Remove rule</Button>}
      </div>) : <p>No future category rules.</p>}
    </Card>
    {ruleTarget && <Confirm title="Save future category rule?" cancel={() => setRuleTarget(undefined)}>
      <p>Match {ruleTarget.transaction.payee ? `the exact payee “${ruleTarget.transaction.payee.name}”` : `the exact memo “${ruleTarget.transaction.memo}”`} and assign {ruleTarget.category.group.name} / {ruleTarget.category.name} to future uncategorized transactions. This will not change existing transactions.</p>
      <div className="buttons"><Button onClick={() => setRuleTarget(undefined)}>Cancel</Button>
        <Button appearance="primary" disabled={!connected || busy} onClick={() => void review(ruleTarget, 'rule').then(() => setRuleTarget(undefined))}>Confirm future rule</Button></div>
    </Confirm>}
  </main>;
}
