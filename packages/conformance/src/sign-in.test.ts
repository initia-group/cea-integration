import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Browser } from './browser.js';
import { signInBindingChecks } from './sign-in-checks.js';
import { altered, deliver } from './sign-in.js';
import type { Callback } from './sign-in.js';
import type { TestIssuer } from './test-issuer.js';
import { fixtureConfig } from './testing/fixture-defects.js';

interface Received { readonly method: string; readonly url: string; readonly body: string; readonly cookie?: string }

const servers: { close(): void }[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

/** An application callback that records the requests it receives. */
async function application(initialSetCookies: readonly string[] = []): Promise<{
  readonly origin: string; readonly received: Received[]; readonly setCookies: string[];
}> {
  const received: Received[] = [];
  const setCookies = [...initialSetCookies];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    if (request.url === '/auth/login') return void response.writeHead(303, { location: '/', 'set-cookie': [...setCookies] }).end();
    received.push({ method: request.method ?? '', url: request.url ?? '', body,
      ...(request.headers.cookie === undefined ? {} : { cookie: request.headers.cookie }) });
    response.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received, setCookies };
}

describe('delivering an authorization response to the callback', () => {
  const parameters = (): URLSearchParams => new URLSearchParams({ code: 'c-1', state: 's-1' });

  it('posts the response\'s parameters as a form in the response mode form_post, keeping the redirect URI\'s own query', async () => {
    const app = await application();
    const callback: Callback = { url: new URL(`${app.origin}/auth/callback?tenant=a`), parameters: parameters(), mode: 'form_post' };

    const { status } = await deliver(new Browser(app.origin), callback);

    expect(status).toBe(204);
    expect(app.received).toEqual([{ method: 'POST', url: '/auth/callback?tenant=a', body: 'code=c-1&state=s-1' }]);
  });

  it('sends the response\'s parameters in the query of a GET in the response mode query', async () => {
    const app = await application();

    await deliver(new Browser(app.origin), { url: new URL(`${app.origin}/auth/callback`), parameters: parameters(), mode: 'query' });

    expect(app.received).toEqual([{ method: 'GET', url: '/auth/callback?code=c-1&state=s-1', body: '' }]);
  });

  it('alters a copy of the response\'s parameters and keeps the mode', async () => {
    const app = await application();
    const callback: Callback = { url: new URL(`${app.origin}/auth/callback?tenant=a`), parameters: parameters(), mode: 'form_post' };

    await deliver(new Browser(app.origin), altered(callback, (values) => values.delete('state')));

    expect(app.received).toEqual([{ method: 'POST', url: '/auth/callback?tenant=a', body: 'code=c-1' }]);
    expect(callback.parameters.get('state')).toBe('s-1');
  });
});

describe('the cookies a browser sends with the cross-site delivery of an authorization response', () => {
  // The issuer's page or redirect delivers the response from another site than the application's (SameSite, RFC 6265bis).
  const cases = [
    ['SameSite=None; Secure', 'form_post', true],
    ['SameSite=Lax', 'form_post', false],
    ['SameSite=Strict', 'form_post', false],
    ['no SameSite attribute', 'form_post', false],
    ['SameSite=None without Secure', 'form_post', false],
    ['SameSite=None; Secure', 'query', true],
    ['SameSite=Lax', 'query', true],
    ['SameSite=Strict', 'query', false],
    ['no SameSite attribute', 'query', true],
    ['SameSite=None without Secure', 'query', false],
  ] as const;
  const attributes: Record<(typeof cases)[number][0], string> = {
    'SameSite=None; Secure': '; SameSite=None; Secure', 'SameSite=Lax': '; SameSite=Lax', 'SameSite=Strict': '; SameSite=Strict',
    'no SameSite attribute': '', 'SameSite=None without Secure': '; SameSite=None',
  };

  it.each(cases)('applies the browser rules to a cookie with %s in the response mode %s (sent: %s)', async (cookie, mode, sent) => {
    const app = await application([`login=l-1; Path=/; HttpOnly${attributes[cookie]}`]);
    const browser = new Browser(app.origin, 'browser');
    await browser.request(`${app.origin}/auth/login`);

    const { withheld } = await deliver(browser,
      { url: new URL(`${app.origin}/auth/callback`), parameters: new URLSearchParams({ state: 's-1' }), mode });

    expect(app.received.at(-1)?.cookie).toBe(sent ? 'login=l-1' : undefined);
    expect(withheld.map((cookie) => cookie.name)).toEqual(sent ? [] : ['login']);
  });

  it('names why a SameSite=Lax cookie was withheld from the form post', async () => {
    const app = await application(['login=l-1; Path=/; HttpOnly; SameSite=Lax']);
    const browser = new Browser(app.origin, 'browser');
    await browser.request(`${app.origin}/auth/login`);

    const { withheld } = await deliver(browser,
      { url: new URL(`${app.origin}/auth/callback`), parameters: new URLSearchParams(), mode: 'form_post' });

    expect(withheld).toEqual([{ name: 'login', reason: expect.stringMatching(/SameSite=Lax.*cross-site POST/) }]);
  });

  it('sends every cookie of the application\'s origin when told to ignore SameSite, as the checks other than cross-site-callback do', async () => {
    const app = await application(['login=l-1; Path=/; SameSite=Strict']);
    const browser = new Browser(app.origin);
    await browser.request(`${app.origin}/auth/login`);

    const { withheld } = await deliver(browser,
      { url: new URL(`${app.origin}/auth/callback`), parameters: new URLSearchParams(), mode: 'form_post' });

    expect(app.received.at(-1)?.cookie).toBe('login=l-1');
    expect(withheld).toEqual([]);
  });

  it('sends a SameSite=Strict cookie with the application\'s own requests', async () => {
    const app = await application(['session=s-1; Path=/; SameSite=Strict']);
    const browser = new Browser(app.origin, 'browser');
    await browser.request(`${app.origin}/auth/login`);

    await browser.request(`${app.origin}/api/me`);

    expect(app.received.at(-1)?.cookie).toBe('session=s-1');
  });

  it('rejects a SameSite=None cookie without Secure when it is set, keeping the cookie of that name it already has', async () => {
    const app = await application(['login=l-2; Path=/; SameSite=None']);
    const browser = new Browser(app.origin, 'browser');
    await browser.request(`${app.origin}/auth/login`);
    const { withheld: rejectedAlone } = await browser.request(`${app.origin}/api/me`);

    expect(app.received.at(-1)?.cookie).toBeUndefined();
    expect(rejectedAlone).toEqual([{ name: 'login', reason: expect.stringMatching(/SameSite=None without Secure.*reject/) }]);

    // A valid cookie of the same name is not replaced by a rejected one.
    const kept = await application(['login=l-1; Path=/; SameSite=None; Secure']);
    const secondBrowser = new Browser(kept.origin, 'browser');
    await secondBrowser.request(`${kept.origin}/auth/login`);
    kept.setCookies.splice(0, kept.setCookies.length, 'login=l-2; Path=/; SameSite=None');
    await secondBrowser.request(`${kept.origin}/auth/login`);
    const { withheld } = await deliver(secondBrowser,
      { url: new URL(`${kept.origin}/auth/callback`), parameters: new URLSearchParams(), mode: 'form_post' });

    expect(kept.received.at(-1)?.cookie).toBe('login=l-1');
    expect(withheld).toEqual([]);
  });

  it('stores a SameSite=None cookie without Secure when told to ignore SameSite', async () => {
    const app = await application(['login=l-1; Path=/; SameSite=None']);
    const browser = new Browser(app.origin);
    await browser.request(`${app.origin}/auth/login`);

    await browser.request(`${app.origin}/api/me`);

    expect(app.received.at(-1)?.cookie).toBe('login=l-1');
  });
});

describe('the check cross-site-callback', () => {
  it('reports a sign-in that stopped before the authorization response without naming a response mode', async () => {
    // The application's sign-in redirects to its own page, which answers 204 instead of reaching the authorization endpoint.
    const app = await application();
    const check = signInBindingChecks.find((candidate) => candidate.id === 'cross-site-callback')!;
    const issuer = { issuer: 'http://127.0.0.1:1/realms/cea' } as TestIssuer;

    const outcome = await check.run({ config: { ...fixtureConfig(0), baseUrl: app.origin }, issuer });

    expect(outcome.verdict).toBe('skipped');
    expect(outcome.observations[0]).toBe('A browser applying the SameSite cookie rules of current browsers was to deliver ' +
      'a valid authorization response cross-site.');
    expect(outcome.observations.join(' ')).not.toMatch(/response mode/);
  });
});
