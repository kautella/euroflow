import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useConnection } from './connection';
import { Button, Card, Confirm, Field, Heading, Input, Notice, Pill } from './components';
import { describe, money, request } from './client';
import type { Budget } from './client';

type AiConfig = { configured: boolean; provider: string | null; model: string | null; credentialStored: boolean };
type Proposal = {
  id: string; transactionId: string; transactionVersion: number; categoryId: string; reason: string;
  confidence: number; provider: string; model: string; proposedBy: string; status: string;
  proposer: { email: string };
  category: { id: string; name: string; group: { name: string } };
  transaction: { id: string; version: number; date: string; amountCents: number; currency: string;
    payee: { name: string } | null; memo: string | null; category: { id: string; name: string } | null };
};
type ProposalList = { proposals: Proposal[] };
type AiRule = { id: string; payee: { name: string } | null; matchMemo: string | null;
  category: { name: string; group: { name: string } }; creator: { email: string }; updatedAt: string };
type Activity = Budget['activity'][number];

function monthNow() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}
function send<T>(path: string, method: string, body: object, sessionId: string) {
  return request<T>(path, method, body, sessionId, crypto.randomUUID());
}

export function AiPage() {
  const { identity, connected, notifyFailure } = useConnection();
  const queryClient = useQueryClient();
  const session = identity.session.id;
  const admin = identity.member.role === 'ADMIN';
  const [month, setMonth] = useState(monthNow);
  const [selected, setSelected] = useState<string[]>([]);
  const [prompt, setPrompt] = useState('');
  const [disclose, setDisclose] = useState(false);
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [answer, setAnswer] = useState('');
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [ruleTarget, setRuleTarget] = useState<Proposal>();
  const config = useQuery({ queryKey: ['ai-config', session], queryFn: () => request<AiConfig>('/ai/config', 'GET', undefined, session), enabled: connected });
  const budget = useQuery({ queryKey: ['budget', session, month], queryFn: () => request<Budget>(`/budget/${month}`, 'GET', undefined, session), enabled: connected });
  const proposals = useQuery({ queryKey: ['ai-proposals', session], queryFn: () => request<ProposalList>('/ai/proposals', 'GET', undefined, session), enabled: connected && config.data?.configured });
  const rules = useQuery({ queryKey: ['ai-rules', session], queryFn: () => request<{ rules: AiRule[] }>('/ai/rules', 'GET', undefined, session), enabled: connected && config.data?.configured });
  const uncategorized = (budget.data?.activity ?? []).filter(row => !row.categoryId && !row.openingSettlement && !row.locked && !row.splitId);
  const chosen = selected.map(id => uncategorized.find(row => row.entryId === id)).filter((row): row is Activity => !!row);
  const pending = proposals.data?.proposals.filter(item => item.status === 'PENDING') ?? [];
  const sentPreview = {
    prompt: prompt.trim(),
    transactions: chosen.map((row, index) => ({ reference: `selection-${index + 1}`, date: row.date,
      amountCents: row.amountCents, currency: 'EUR', payee: row.payee, memo: row.memo, category: null })),
  };
  const allowedCategories = (budget.data?.groups.flatMap(group => group.categories.map(category => ({
    name: category.name, group: group.name,
  }))) ?? []).map((category, index) => ({ reference: `category-${index + 1}`, ...category }));

  async function act(action: () => Promise<unknown>, message: string) {
    setBusy(true); setNotice(undefined);
    try { await action(); setNotice({ text: message }); }
    catch (error) { notifyFailure(error); setNotice({ text: describe(error), error: true }); }
    finally { setBusy(false); }
  }
  async function saveConfig(event: React.FormEvent) {
    event.preventDefault();
    await act(async () => {
      await send('/ai/config', 'PUT', { model: model.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }, session);
      setApiKey(''); await queryClient.invalidateQueries({ queryKey: ['ai-config', session] });
    }, 'OpenAI configuration saved.');
  }
  async function disable() {
    await act(async () => { await send('/ai/config', 'DELETE', {}, session); await queryClient.invalidateQueries({ queryKey: ['ai-config', session] }); }, 'AI assistance disabled and credential removed.');
  }
  async function explain() {
    setBusy(true); setNotice(undefined); setAnswer('');
    try {
      const result = await send<{ answer: string }>('/ai/explanations', 'POST', {
        prompt: prompt.trim(), transactionIds: selected, sendContext: true,
      }, session);
      setAnswer(result.answer);
    } catch (error) { notifyFailure(error); setNotice({ text: describe(error), error: true }); }
    finally { setBusy(false); }
  }
  async function suggest() {
    await act(async () => {
      await send('/ai/proposals', 'POST', { transactionIds: selected, sendContext: true }, session);
      await queryClient.invalidateQueries({ queryKey: ['ai-proposals', session] });
    }, 'Suggestions saved for review. No categories have changed.');
  }
  async function review(item: Proposal, action: 'accept' | 'reject' | 'rule') {
    await act(async () => {
      await send(`/ai/proposals/${item.id}/${action}`, 'POST', action === 'accept' ? { version: item.transaction.version }
        : action === 'rule' ? { confirmed: true } : {}, session);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['ai-proposals', session] }),
        queryClient.invalidateQueries({ queryKey: ['ai-rules', session] }),
        queryClient.invalidateQueries({ queryKey: ['budget', session] }),
      ]);
    }, action === 'accept' ? 'Category updated after your confirmation.' : action === 'rule'
      ? 'Rule saved for future transactions only.' : 'Suggestion dismissed.');
  }

  return <main>
    <Heading path="Insights" title="AI assistance" />
    {notice && <Notice tone={notice.error ? 'error' : 'notice'}>{notice.text}</Notice>}
    {admin && <Card title="Provider configuration">
      <p className="muted">OpenAI Responses API is the supported provider. AI is off until an administrator configures a model and API key. The key stays encrypted on this server and is never returned to the browser. Requests go only to api.openai.com when you explicitly submit one.</p>
      <p><Pill tone={config.data?.configured ? 'ok' : 'idle'}>{config.data?.configured ? 'Configured' : 'Off'}</Pill>{config.data?.model ? ` · OpenAI · ${config.data.model}` : ''}{config.data?.credentialStored ? ' · API key stored' : ''}</p>
      <form onSubmit={saveConfig}>
        <Field id="ai-model" label="OpenAI model ID"><Input id="ai-model" required maxLength={120} value={model || config.data?.model || ''} onChange={event => setModel(event.target.value)} placeholder="Choose a model available to your API key" /></Field>
        <Field id="ai-key" label={config.data?.credentialStored ? 'Replace API key (leave empty to keep current)' : 'OpenAI API key'}><Input id="ai-key" type="password" autoComplete="new-password" value={apiKey} onChange={event => setApiKey(event.target.value)} /></Field>
        <Button type="submit" appearance="primary" disabled={!connected || busy || (!apiKey.trim() && !config.data?.credentialStored)}>Save configuration</Button>
        {config.data?.configured && <Button disabled={!connected || busy} onClick={() => void disable()}>Disable and remove key</Button>}
      </form>
    </Card>}
    {!config.data?.configured && <Notice tone="notice">AI is disabled. No prompt or household financial data is sent anywhere until an administrator configures a provider.</Notice>}
    {config.data?.configured && <>
      <Card title="Ask about selected activity">
        <p className="muted">Select up to 10 uncategorized transactions. Before sending, review the exact prompt and selected transaction fields below. The provider receives only those fields and the prompt.</p>
        <Field id="ai-month" label="Activity month"><Input id="ai-month" type="month" value={month} onChange={event => { setMonth(event.target.value); setSelected([]); }} /></Field>
        {uncategorized.length ? <div className="ai-activity">{uncategorized.map(row => <label key={`${row.entryId}-${row.splitId ?? ''}`}>
          <input type="checkbox" checked={selected.includes(row.entryId)} disabled={busy || (!selected.includes(row.entryId) && selected.length >= 10)}
            onChange={event => setSelected(value => event.target.checked ? [...value, row.entryId] : value.filter(id => id !== row.entryId))} />
          <span>{row.date} · {row.payee ?? row.description} · {money(row.amountCents)} · {row.account} · {row.memo ?? 'No memo'}</span>
        </label>)}</div> : <p>No uncategorized activity in this month.</p>}
        <Field id="ai-prompt" label="Question"><Input id="ai-prompt" maxLength={500} value={prompt} onChange={event => setPrompt(event.target.value)} placeholder="For example: What stands out in this spending?" /></Field>
        <label className="choice"><input type="checkbox" checked={disclose} onChange={event => setDisclose(event.target.checked)} />I reviewed this information and want to send it to OpenAI.</label>
        <details className="ai-disclosure"><summary>Review question context</summary><pre>{JSON.stringify(sentPreview, null, 2)}</pre></details>
        <details className="ai-disclosure"><summary>Review category proposal context</summary><pre>{JSON.stringify({ transactions: sentPreview.transactions, allowedCategories }, null, 2)}</pre></details>
        <div className="buttons"><Button appearance="primary" disabled={!connected || busy || !disclose || !prompt.trim()} onClick={() => void explain()}>Send question</Button>
          <Button disabled={!connected || busy || !disclose || !selected.length} onClick={() => void suggest()}>Suggest categories</Button></div>
        {answer && <Card title="Explanation"><p className="ai-answer">{answer}</p><p className="muted">Generated by OpenAI {config.data.model}. Verify this explanation against your records.</p></Card>}
      </Card>
      <Card title={`Category proposals · ${pending.length} awaiting review`}>
        <p className="muted">Every proposal shows its source, confidence and reason. Accepting changes one transaction category through the administrator ledger boundary. Saving a rule is a separate confirmation and applies only to future transactions.</p>
        {proposals.data?.proposals.length ? proposals.data.proposals.map(item => <article className="ai-proposal" key={item.id}>
          <div><strong>{item.transaction.date} · {item.transaction.payee?.name ?? item.transaction.memo ?? 'Transaction'}</strong>
            <p>{money(item.transaction.amountCents, item.transaction.currency)} · Proposed: {item.category.group.name} / {item.category.name} · {item.confidence}% confidence</p>
            <p>{item.reason}</p><p className="muted">OpenAI · {item.model} · proposed by {item.proposer.email} · {item.status.toLowerCase()}</p></div>
          {item.status === 'PENDING' && <div className="buttons"><Button disabled={!connected || busy || !admin} appearance="primary" onClick={() => void review(item, 'accept')}>Confirm category</Button>
            <Button disabled={!connected || busy} onClick={() => void review(item, 'reject')}>Dismiss</Button></div>}
          {item.status === 'ACCEPTED' && (item.transaction.payee || item.transaction.memo) && admin && <Button disabled={!connected || busy} onClick={() => setRuleTarget(item)}>Save future rule</Button>}
        </article>) : <p>No category proposals yet.</p>}
      </Card>
      <Card title="Future category rules">
        <p className="muted">Rules are exact matches and apply only when new transactions are created or imported. Existing entries are never changed by a rule.</p>
        {rules.data?.rules.length ? rules.data.rules.map(rule => <div className="ai-proposal" key={rule.id}>
          <div><strong>{rule.payee ? `Payee exactly ${rule.payee.name}` : `Memo exactly ${rule.matchMemo}`}</strong>
            <p>{rule.category.group.name} / {rule.category.name}</p><p className="muted">Last saved by {rule.creator.email} · {new Date(rule.updatedAt).toISOString()}</p></div>
          {admin && <Button disabled={!connected || busy} onClick={() => void act(async () => {
            await send(`/ai/rules/${rule.id}`, 'DELETE', {}, session);
            await queryClient.invalidateQueries({ queryKey: ['ai-rules', session] });
          }, 'Future category rule removed.')}>Remove rule</Button>}
        </div>) : <p>No future category rules.</p>}
      </Card>
    </>}
    {ruleTarget && <Confirm title="Save future category rule?" cancel={() => setRuleTarget(undefined)}>
      <p>Match {ruleTarget.transaction.payee ? `the exact payee “${ruleTarget.transaction.payee.name}”` : `the exact memo “${ruleTarget.transaction.memo}”`} and assign {ruleTarget.category.group.name} / {ruleTarget.category.name} to future uncategorized transactions. This will not change existing transactions.</p>
      <div className="buttons"><Button onClick={() => setRuleTarget(undefined)}>Cancel</Button>
        <Button appearance="primary" disabled={!connected || busy} onClick={() => void review(ruleTarget, 'rule').then(() => setRuleTarget(undefined))}>Confirm future rule</Button></div>
    </Confirm>}
  </main>;
}
