// @vitest-environment jsdom

import { act } from 'react';
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdentityResponse } from '../../shared/identity';
import type { IdentityResult } from '../api/identity';
import type { LogoutResult } from '../api/logout';
import { App } from '../App';
import { IdentityPage } from './IdentityPage';

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  vi.unstubAllGlobals();
});

async function render(view: ReactElement): Promise<HTMLElement> {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(view));
  return container;
}

const logout = async () => ({ status: 'requestFailed' } as const);

const heading = (element: HTMLElement) => element.querySelector('h1')?.textContent;
const links = (element: HTMLElement) =>
  [...element.querySelectorAll('a')].map((link) => [link.textContent, link.getAttribute('href')]);

const identity: IdentityResponse = {
  subject: '6f1c2c9e-0000-4000-8000-000000000001',
  email: 'user@cea.local',
  name: 'Demo User',
  username: 'user@cea.local',
  issuer: 'http://localhost:58080/realms/cea',
  clientId: 'app-reference-demo',
  sessionExpiresAt: '2026-12-04T10:05:00.000Z',
};

describe('public page', () => {
  it('offers sign-in through the backend and the identity page', async () => {
    const view = await render(<App path='/' search='' />);

    expect(heading(view)).toBe('An application signed in through CEA');
    expect(links(view)).toEqual(expect.arrayContaining([['Sign in', '/auth/login'], ['View your identity', '/identity']]));
    expect(view.querySelector('[role="alert"], [role="status"]')).toBeNull();
    expect(document.title).toBe('Public page – CEA reference application');
  });

  it.each([
    ['accessDenied', 'Sign-in ended without access'],
    ['failed', 'Sign-in could not be completed'],
    ['unavailable', 'Keycloak is not reachable'],
  ])('explains the returned sign-in outcome %s', async (notice, title) => {
    const view = await render(<App path='/' search={`?signIn=${notice}`} />);

    expect(view.textContent).toContain(title);
  });

  it('ignores unknown notices', async () => {
    const view = await render(<App path='/' search='?signIn=<script>' />);

    expect(view.querySelector('[role="alert"], [role="status"]')).toBeNull();
  });

  it('shows a not-found view for other paths', async () => {
    expect(heading(await render(<App path='/admin' search='' />))).toBe('Page not found');
  });
});

describe('identity page', () => {
  const renderIdentity = (result: IdentityResult) => render(<IdentityPage logout={logout} loadIdentity={async () => result} />);

  it('continues successful sign-out at the backend-provided destination', async () => {
    const view = await render(<IdentityPage
      loadIdentity={async () => ({ status: 'authorized', identity })}
      logout={async () => ({ status: 'signedOut', redirectTo: 'https://idp.example/logout' })}
    />);
    const assign = vi.fn();
    vi.stubGlobal('window', new Proxy(window, {
      get: (target, key) => key === 'location' ? { assign } : Reflect.get(target, key),
    }));

    await act(async () => view.querySelector('button')!.click());

    expect(assign).toHaveBeenCalledWith('https://idp.example/logout');
    expect(view.querySelector('[role="alert"]')).toBeNull();
    expect(view.querySelector('button')!.getAttribute('aria-busy')).toBe('true');
  });

  it('keeps the pending sign-out focusable and ignores repeated clicks', async () => {
    const logout = vi.fn<() => Promise<LogoutResult>>().mockReturnValue(new Promise(() => {}));
    const view = await render(<IdentityPage loadIdentity={async () => ({ status: 'authorized', identity })} logout={logout} />);
    const button = view.querySelector('button')!;

    await act(async () => button.click());
    await act(async () => button.click());

    expect(logout).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-disabled')).toBe('true');
  });

  it('announces the running session check', async () => {
    const view = await render(<IdentityPage logout={logout} loadIdentity={() => new Promise(() => {})} />);

    expect(view.querySelector('[role="status"]')!.textContent).toBe('Checking your session');
  });

  it.each(['response', 'rejection'] as const)('shows failed sign-out and allows retry after a %s failure', async failure => {
    const logout = vi.fn<() => Promise<LogoutResult>>();
    if (failure === 'response') logout.mockResolvedValueOnce({ status: 'requestFailed' });
    else logout.mockRejectedValueOnce(new Error('Unavailable'));
    logout.mockResolvedValue({ status: 'signedOut', redirectTo: 'https://idp.example/logout' });
    const view = await render(<IdentityPage
      loadIdentity={async () => ({ status: 'authorized', identity })}
      logout={logout}
    />);
    const assign = vi.fn();
    vi.stubGlobal('window', new Proxy(window, {
      get: (target, key) => key === 'location' ? { assign } : Reflect.get(target, key),
    }));

    await act(async () => view.querySelector('button')!.click());

    expect(view.querySelector('[role="alert"]')!.textContent).toContain('Sign-out could not be completed');
    expect(view.querySelector('button')!.getAttribute('aria-busy')).toBeNull();
    expect(assign).not.toHaveBeenCalled();

    await act(async () => view.querySelector('button')!.click());

    expect(assign).toHaveBeenCalledWith('https://idp.example/logout');
    expect(view.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows the identity the backend released', async () => {
    const view = await renderIdentity({ status: 'authorized', identity });

    expect(heading(view)).toBe('Demo User');
    expect([...view.querySelectorAll('button')].map(button => button.textContent)).toContain('Sign out');
    const terms = [...view.querySelectorAll('dt')].map((term) => [term.textContent, term.nextElementSibling?.textContent]);
    expect(terms).toEqual(expect.arrayContaining([
      ['Email', 'user@cea.local'],
      ['Subject', identity.subject],
      ['Issuer', identity.issuer],
      ['Client ID', identity.clientId],
    ]));
  });

  it.each([
    ['sessionRequired', 'Sign in to see your identity', 'Sign in'],
    ['sessionExpired', 'Your session has ended', 'Sign in again'],
  ] as const)('shows no identity when the backend refuses with %s', async (status, title, action) => {
    const view = await renderIdentity({ status });

    expect(heading(view)).toBe(title);
    expect(links(view)).toContainEqual([action, '/auth/login']);
    expect(view.querySelector('dl')).toBeNull();
  });

  it('lets the user retry a failed session check', async () => {
    const loadIdentity = vi.fn<() => Promise<IdentityResult>>()
      .mockResolvedValueOnce({ status: 'providerUnavailable' })
      .mockResolvedValueOnce({ status: 'authorized', identity });
    const view = await render(<IdentityPage logout={logout} loadIdentity={loadIdentity} />);
    expect(heading(view)).toBe('Could not check your session');

    await act(async () => view.querySelector('button')!.click());
    expect(heading(view)).toBe('Demo User');
  });

  it('ignores an earlier, slower session check', async () => {
    let answerFirst: (result: IdentityResult) => void = () => {};
    const loadIdentity = vi.fn<() => Promise<IdentityResult>>()
      .mockReturnValueOnce(new Promise((accept) => { answerFirst = accept; }))
      .mockResolvedValueOnce({ status: 'providerUnavailable' })
      .mockResolvedValue({ status: 'authorized', identity });
    const view = await render(<IdentityPage logout={logout} loadIdentity={loadIdentity} />);
    // StrictMode-free render: the first check is still pending, so start a second one.
    expect(view.textContent).toContain('Checking your session');
    await act(async () => root!.render(<IdentityPage logout={logout} loadIdentity={async () => loadIdentity()} />));
    expect(heading(view)).toBe('Could not check your session');

    await act(async () => answerFirst({ status: 'sessionRequired' }));
    expect(heading(view)).toBe('Could not check your session');
  });
});
