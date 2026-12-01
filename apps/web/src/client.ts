export type Role = 'ADMIN' | 'MEMBER';

export type Identity = {
  household: string;
  member: { id: string; email: string; role: Role };
  session: { id: string; expiresAt: string };
};

export type AccessState = {
  phase: 'setup' | 'login' | 'signed-in';
  identity: Identity | null;
  setupAvailable: boolean;
  mailAvailable: boolean;
  serverTime: string;
};

export type Member = {
  id: string; email: string; role: Role; enabled: boolean; emailVerified?: boolean; createdAt: string;
};
export type Session = { id: string; current: boolean; issuedAt: string; expiresAt: string };

export class RequestError extends Error {
  constructor(public status: number, public reason: string, public sessionId?: string) {
    super(reason);
  }
}

export async function request<T>(path: string, method = 'GET', body?: object, sessionId?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (sessionId) headers['X-Euroflow-Session'] = sessionId;
  if (method !== 'GET' && body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api' + path, {
    method,
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(method === 'GET' || body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new RequestError(response.status, payload?.error ?? 'unavailable', sessionId);
  }
  return response.status === 204 ? undefined as T : response.json();
}

// A rejection only invalidates the session the request was made under. A late
// answer from an older tab must not clear a session signed in afterwards.
export function sessionRejected(error: unknown, currentSessionId?: string) {
  return error instanceof RequestError && error.status === 401
    && (!error.sessionId || error.sessionId === currentSessionId);
}

export function linkFailed(error: unknown) {
  return !!error && (!(error instanceof RequestError) || (error.status >= 500 && error.reason !== 'mail_off'));
}

const messages: Record<string, string> = {
  invalid_input: 'Check the values you entered.',
  wrong_origin: 'This URL differs from the origin configured on your Euroflow server.',
  setup_token: 'Check the setup token on your Euroflow server.',
  setup_complete: 'Setup has already been completed. Sign in to continue.',
  mail_off: 'Email delivery is disabled on the server.',
  invalid_code: 'This code is incorrect, expired, or used. Try again or request a new code.',
  rate_limited: 'Too many attempts. Try again in 10 minutes.',
  sign_in: 'Your session has ended. Sign in again.',
  admin_required: 'An administrator must make this change.',
  member_exists: 'This email is already in the household. You can restore access from the member list.',
  member_missing: 'This account could not be found.',
  last_admin: 'Another enabled administrator must sign in once before you can make this change.',
  session_mismatch: 'This tab shows a different sign-in session. Reload the page before making changes.',
  unavailable: 'The home server is unavailable. Check your connection before trying again.',
};

export function describe(error: unknown) {
  return messages[error instanceof RequestError ? error.reason : 'unavailable'] ?? messages.unavailable;
}

export const roles = { ADMIN: 'Administrator', MEMBER: 'Member' };

export function utc(iso: string) {
  return new Date(iso).toISOString().slice(0, 19).replace('T', ' ');
}
