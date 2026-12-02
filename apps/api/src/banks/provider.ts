import { sign } from 'node:crypto';

export type RemoteAccount = { uid: string; name?: string; currency: string };
export type RemoteTransaction = { transaction_id?: string; entry_reference?: string; transaction_amount: { amount: string; currency: string }; booking_date?: string; value_date?: string; remittance_information?: string[]; credit_debit_indicator: 'CRDT' | 'DBIT'; status: string };
export interface BankProvider {
  startAuth(name: string, country: string, redirectUrl: string, state: string): Promise<string>;
  exchange(code: string): Promise<{ sessionId: string; accounts: RemoteAccount[]; validUntil: string; institution: string }>;
  transactions(accountUid: string, from: string, to: string): Promise<RemoteTransaction[]>;
}
function jwt(appId: string, privateKey: string) {
  const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = enc({ typ: 'JWT', alg: 'RS256', kid: appId }); const now = Math.floor(Date.now() / 1000);
  const body = enc({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: now, exp: now + 3600 });
  const data = `${head}.${body}`; return `${data}.${sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')}`;
}
export function enableBanking(appId: string, privateKey: string, fetcher: typeof fetch = fetch): BankProvider {
  async function request<T>(path: string, init?: RequestInit) {
    const response = await fetcher(`https://api.enablebanking.com${path}`, { ...init, headers: { Authorization: `Bearer ${jwt(appId, privateKey)}`, Accept: 'application/json', 'Content-Type': 'application/json', ...init?.headers } });
    if (!response.ok) throw new Error(`provider_${response.status}`);
    return await response.json() as T;
  }
  return {
    async startAuth(name, country, redirectUrl, state) {
      const result = await request<{ url: string }>('/auth', { method: 'POST', body: JSON.stringify({ aspsp: { name, country }, redirect_url: redirectUrl, state, access: { valid_until: new Date(Date.now() + 90 * 86400_000).toISOString(), balances: true, transactions: true }, psu_type: 'personal' }) });
      return result.url;
    },
    async exchange(code) {
      const session = await request<{ session_id: string; accounts: RemoteAccount[]; access: { valid_until: string }; aspsp: { name: string } }>('/sessions', { method: 'POST', body: JSON.stringify({ code }) });
      return { sessionId: session.session_id, accounts: session.accounts, validUntil: session.access.valid_until, institution: session.aspsp.name };
    },
    async transactions(uid, from, to) {
      const result = await request<{ transactions: RemoteTransaction[]; continuation_key?: string }>(`/accounts/${encodeURIComponent(uid)}/transactions?date_from=${from}&date_to=${to}`);
      const all = result.transactions;
      let key = result.continuation_key;
      for (let page = 0; key && page < 20; page++) {
        const next = await request<{ transactions: RemoteTransaction[]; continuation_key?: string }>(`/accounts/${encodeURIComponent(uid)}/transactions?date_from=${from}&date_to=${to}&continuation_key=${encodeURIComponent(key)}`);
        all.push(...next.transactions); key = next.continuation_key;
      }
      return all;
    },
  };
}
export function mockBankProvider(): BankProvider {
  return {
    async startAuth(_name, _country, redirectUrl, state) { return `${redirectUrl}?code=mock-code&state=${encodeURIComponent(state)}`; },
    async exchange() { return { sessionId: 'mock-session', accounts: [{ uid: 'mock-account-eur', name: 'Sandbox current account', currency: 'EUR' }], validUntil: new Date(Date.now() + 90 * 86400_000).toISOString(), institution: 'Enable Banking Sandbox' }; },
    async transactions() { return [{ transaction_id: 'mock-tx-001', transaction_amount: { amount: '12.34', currency: 'EUR' }, booking_date: new Date().toISOString().slice(0, 10), remittance_information: ['Synthetic sandbox purchase'], credit_debit_indicator: 'DBIT', status: 'BOOK' }]; },
  };
}
