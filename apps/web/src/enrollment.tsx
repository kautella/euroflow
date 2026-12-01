import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { describe, request } from './client';
import type { AccessState } from './client';
import { Brand, Button, Field, Input, Notice, Pill, Spinner } from './components';

type AccessProps = {
  state?: AccessState;
  connected: boolean;
  checking: boolean;
  check: () => Promise<unknown>;
  run: <T>(action: () => Promise<T>) => Promise<T>;
};

export function Enrollment({ state, connected, checking, check, run }: AccessProps) {
  const setup = state?.phase === 'setup';
  const available = !!(setup ? state?.setupAvailable : state?.mailAvailable);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [token, setToken] = useState('');
  const [challenge, setChallenge] = useState('');
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const first = useRef<HTMLInputElement>(null);

  useEffect(() => { if (connected) first.current?.focus(); }, [connected, challenge]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !connected) return;
    setError('');
    setPending(true);
    try {
      if (challenge) {
        const input = { email: email.trim(), challenge, code };
        await run(() => request(setup ? '/bootstrap/complete' : '/login/verify', 'POST',
          setup ? { ...input, token, name } : input));
        setCode('');
        setToken('');
        await check();
      } else {
        const next = await run(() => request<{ challenge: string }>(setup ? '/bootstrap/code' : '/login/code',
          'POST', setup ? { email: email.trim(), token } : { email: email.trim() }));
        setChallenge(next.challenge);
      }
    } catch (error) {
      setError(describe(error));
      void check();
    } finally { setPending(false); }
  }

  return <main className="entry-screen">
    <div className="entry-top">
      <Brand />
      <span role="status"><Pill tone={connected ? 'ok' : checking ? 'pending' : 'warn'}>
        {connected ? 'LAN connected' : checking ? 'Checking link' : 'Offline'}
      </Pill></span>
    </div>
    <div className="card entry-card">
      <h1>{setup ? 'Set up Euroflow' : 'Sign in to Euroflow'}</h1>
      {!connected && <Notice tone="warning">{checking ? 'Checking the home server…' : 'Connect to your home server to continue.'}</Notice>}
      {connected && !available && <Notice tone="warning">
        {setup ? 'Configure a setup token and email delivery on the home server.' : 'The home server has email delivery disabled.'}
      </Notice>}
      {available && <form onSubmit={submit}>
        <fieldset disabled={pending || !connected} className="form-flow">
          <p className="muted">{challenge
            ? setup ? `Check ${email} for the administrator code.` : `If ${email} has access, you’ll receive a code shortly.`
            : setup ? 'Create your household and verify the administrator’s inbox.' : 'Request a one-time code from your own inbox.'}</p>
          {challenge ? <Field id="otp" label="One-time code">
            <Input ref={first} id="otp" className="entry numeric" value={code} onChange={event => setCode(event.target.value)}
              inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}" maxLength={8}
              aria-describedby="otp-help" required />
            <small id="otp-help">Enter the 8-digit code within 10 minutes.</small>
          </Field> : <>
            {setup && <Field id="household-name" label="Household name">
              <Input ref={first} id="household-name" value={name} onChange={event => setName(event.target.value)}
                maxLength={80} required />
            </Field>}
            <Field id="email" label={setup ? 'Administrator email' : 'Email address'}>
              <Input ref={setup ? undefined : first} id="email" type="email" value={email}
                onChange={event => setEmail(event.target.value)} maxLength={254} autoComplete="email" autoCapitalize="none" required />
            </Field>
            {setup && <Field id="bootstrap-token" label="Setup token">
              <Input id="bootstrap-token" type="password" autoComplete="off" value={token}
                onChange={event => setToken(event.target.value)} maxLength={128} required aria-describedby="token-help" />
              <small id="token-help">Use the token from your server’s deployment configuration.</small>
            </Field>}
          </>}
          <div className="buttons">
            <Button appearance="primary" type="submit">{pending && <Spinner />}{challenge ? setup ? 'Create household' : 'Sign in' : 'Send code'}</Button>
            {challenge && <Button appearance="quiet" onClick={() => {
              setChallenge('');
              setCode('');
              setError('');
            }}>Start over</Button>}
          </div>
        </fieldset>
      </form>}
      {error && <Notice tone="error">{error}</Notice>}
      {!connected && !checking && <div><Button onClick={() => void check()}>Check connection</Button></div>}
    </div>
  </main>;
}
