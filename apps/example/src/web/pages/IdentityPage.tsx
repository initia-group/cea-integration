import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import type { IdentityResult } from '../api/identity';
import type { LogoutResult } from '../api/logout';
import { Notice } from '../components/Notice';
import { Loading, Spinner } from '../components/Spinner';
import { ExampleLayout } from '../templates/ExampleLayout';

const formatTime = (value: string): string =>
  new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value));

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }): ReactElement {
  return (
    <div className='record__row'>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const refusalViews = {
  sessionRequired: {
    title: 'Sign in to see your identity',
    message: 'The backend found no session for this browser, so it did not release an identity.',
    action: 'Sign in',
  },
  sessionExpired: {
    title: 'Your session has ended',
    message: 'The backend no longer accepts this session. ' +
      'Sign in again to continue.',
    action: 'Sign in again',
  },
} as const;

export function IdentityPage({ loadIdentity, logout }: {
  readonly loadIdentity: () => Promise<IdentityResult>;
  readonly logout: () => Promise<LogoutResult>;
}): ReactElement {
  const [signingOut, setSigningOut] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const signOut = async (): Promise<void> => {
    setSigningOut(true);
    setLogoutFailed(false);
    try {
      const result = await logout();
      if (result.status === 'requestFailed') {
        setLogoutFailed(true);
        setSigningOut(false);
        return;
      }
      window.location.assign(result.redirectTo);
    } catch { setLogoutFailed(true); setSigningOut(false); }
  };
  const [result, setResult] = useState<IdentityResult | null>(null);
  // Only the latest check may set the result; an earlier, slower answer is dropped.
  const latest = useRef(0);
  const load = useCallback(() => {
    const request = ++latest.current;
    setResult(null);
    void loadIdentity().then((next) => {
      if (request === latest.current) setResult(next);
    });
  }, [loadIdentity]);
  useEffect(() => {
    load();
    return () => { latest.current += 1; };
  }, [load]);

  if (result === null) {
    return (
      <ExampleLayout title='Your identity'>
        <h1 className='visually-hidden'>Your identity</h1>
        <Loading label='Checking your session' />
      </ExampleLayout>
    );
  }

  if (result.status === 'sessionRequired' || result.status === 'sessionExpired') {
    const { title, message, action } = refusalViews[result.status];
    return (
      <ExampleLayout title={title}>
        <div className='intro'>
          <h1>{title}</h1>
          <p className='muted'>{message}</p>
        </div>
        <div className='actions'>
          <a className='button button--primary' href='/auth/login'>{action}</a>
          <a className='button button--secondary' href='/'>Go to the public page</a>
        </div>
      </ExampleLayout>
    );
  }

  if (result.status !== 'authorized') {
    return (
      <ExampleLayout title='Could not check your session'>
        <h1>Could not check your session</h1>
        <Notice tone='error' title='The session check failed' announce>
          {result.status === 'providerUnavailable'
            ? 'The backend could not load the signing keys from Keycloak to validate your token.'
            : <>The backend did not answer. Check the environment with <code>npm run dev:status</code>.</>}
        </Notice>
        <div className='actions'>
          <button type='button' className='button button--primary' onClick={load}>Try again</button>
        </div>
      </ExampleLayout>
    );
  }

  const { identity } = result;
  return (
    <ExampleLayout title='Your identity'>
      <div className='intro'>
        <h1>{identity.name ?? identity.email ?? identity.subject}</h1>
        <p className='muted'>
          This application&apos;s backend validated your session and its access token for this request.
        </p>
      </div>
      <dl className='record' aria-label='Signed-in identity'>
        {identity.name !== null && <Field label='Name'>{identity.name}</Field>}
        {identity.email !== null && <Field label='Email'>{identity.email}</Field>}
        {identity.username !== null && <Field label='Username'>{identity.username}</Field>}
        <Field label='Subject'><span className='code'>{identity.subject}</span></Field>
        <Field label='Issuer'><span className='code'>{identity.issuer}</span></Field>
        <Field label='Client ID'><span className='code'>{identity.clientId}</span></Field>
        <Field label='Session valid until'>{formatTime(identity.sessionExpiresAt)}</Field>
      </dl>
      {logoutFailed && (
        <Notice tone='error' title='Sign-out could not be completed' announce>Try signing out again.</Notice>
      )}
      <div className='actions'>
        {/* While signing out the button stays focusable, so keyboard focus is not lost. */}
        <button
          type='button'
          className='button button--secondary'
          aria-busy={signingOut || undefined}
          aria-disabled={signingOut || undefined}
          onClick={() => { if (!signingOut) void signOut(); }}
        >
          <span className='button__label'>Sign out</span>
          {signingOut && <span className='button__busy'><Spinner /></span>}
        </button>
      </div>
    </ExampleLayout>
  );
}
