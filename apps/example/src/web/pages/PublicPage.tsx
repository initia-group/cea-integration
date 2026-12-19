import type { ReactElement, ReactNode } from 'react';
import { signInNotices } from '../../shared/identity';
import type { SignInNotice } from '../../shared/identity';
import { Notice } from '../components/Notice';
import { ExampleLayout } from '../templates/ExampleLayout';

const notices = {
  accessDenied: {
    title: 'Sign-in ended without access',
    message: 'Keycloak returned without granting access to this application. This happens when you cancel ' +
      'the registration confirmation or CEA does not allow access for your account. No session was created.',
  },
  failed: {
    title: 'Sign-in could not be completed',
    message: 'The sign-in response was not valid for this browser, for example because it was already used or ' +
      'expired. No session was created. Start a new sign-in.',
  },
  unavailable: {
    title: 'Keycloak is not reachable',
    message: <>
      The application could not contact the identity provider. Check the environment
      with <code>npm run dev:status</code>, then sign in again.
    </>,
  },
} satisfies Record<SignInNotice, { title: string; message: ReactNode }>;

export function readSignInNotice(search: string): SignInNotice | undefined {
  const value = new URLSearchParams(search).get('signIn');
  return signInNotices.find((notice) => notice === value);
}

export function PublicPage({ notice }: { readonly notice?: SignInNotice | undefined }): ReactElement {
  return (
    <ExampleLayout title='Public page'>
      {notice !== undefined && (
        <Notice tone={notice === 'accessDenied' ? 'warning' : 'error'} title={notices[notice].title} announce>
          {notices[notice].message}
        </Notice>
      )}
      <div className='intro'>
        <h1>An application signed in through CEA</h1>
        <p className='muted'>
          This page is public. Sign in with your CEA account to see the identity this application&apos;s
          backend receives after Keycloak and CEA have allowed access.
        </p>
      </div>
      <div className='actions'>
        <a className='button button--primary' href='/auth/login'>Sign in</a>
        <a className='button button--secondary' href='/identity'>View your identity</a>
      </div>
      <section className='steps' aria-labelledby='sign-in-steps'>
        <h2 id='sign-in-steps'>What happens when you sign in</h2>
        <ol className='steps__list'>
          <li className='steps__item'>Keycloak authenticates your central CEA account.</li>
          <li className='steps__item'>
            On your first sign-in, Keycloak asks you to confirm your registration for this application.
            Cancelling returns you here without access.
          </li>
          <li className='steps__item'>CEA decides whether your account may use this application.</li>
          <li className='steps__item'>
            This application&apos;s backend validates the tokens, keeps them on the server and gives your
            browser only a session cookie. It checks that session before it releases your identity.
          </li>
        </ol>
      </section>
    </ExampleLayout>
  );
}
