import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { CryptoKey, JWTPayload } from 'jose';
import type { RequestHandler } from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createDevelopmentMemoryLock, createDevelopmentMemoryReplayLedger, createDevelopmentMemorySessionStore,
  createSessionCoordinator, discoverCeaProvider,
} from '@initia-group/cea-relying-party';
import { callbackUri, createExampleApp, loginCookie, sessionCookie } from './app.js';

// The reference backend against a local OIDC issuer that signs real RS256
// tokens. The real-Keycloak browser flow is covered by
// scripts/reference-application.test.mjs; this suite covers the rejection
// paths that a cooperative identity provider never produces.

const clientId = 'app-reference-test';
const clientSecret = 'reference-test-secret';

type TokenOverrides = {
  idToken?: Partial<JWTPayload>;
  accessToken?: Partial<JWTPayload>;
  idTokenKey?: CryptoKey;
  status?: number;
  delayMs?: number;
  disconnect?: boolean;
  /** Seconds the issuer's clock runs ahead (positive) or behind (negative) the application's clock. */
  issuerClockOffset?: number;
  /** How the key-set endpoint fails instead of serving the signing key. */
  certs?: KeySetFailure;
};

type KeySetFailure = '503' | 'redirect' | 'non-JSON';
const keySetFailures: readonly KeySetFailure[] = ['503', 'redirect', 'non-JSON'];

let issuerServer: Server;
let issuer: string;
let signingKey: CryptoKey;
let foreignKey: CryptoKey;
let overrides: TokenOverrides = {};
const tokenRequests: { authorization: string | undefined; body: URLSearchParams }[] = [];
/** Code → nonce and PKCE challenge of the authorization request that issued it. */
let refreshGeneration = 0;
const issuedRefreshTokens = new Set<string>();
const issuedCodes = new Map<string, { nonce: string; challenge: string }>();

const seconds = () => Math.floor(Date.now() / 1_000);

async function sign(claims: JWTPayload, key = signingKey, header: { typ?: string } = {}): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test-key', ...header }).sign(key);
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of request) body += String(chunk);
  return body;
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  ({ privateKey: foreignKey } = await generateKeyPair('RS256'));
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };

  issuerServer = createServer(async (request, response) => {
    const url = new URL(request.url!, issuer);
    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/auth`,
        token_endpoint: `${issuer}/token`,
        end_session_endpoint: `${issuer}/logout`,
        jwks_uri: `${issuer}/certs`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
      }));
      return;
    }
    if (url.pathname.endsWith('/certs')) {
      if (overrides.certs === '503') { response.writeHead(503).end(); return; }
      if (overrides.certs === 'redirect') { response.writeHead(302, { location: `${issuer}/maintenance` }).end(); return; }
      if (overrides.certs === 'non-JSON') {
        response.writeHead(200, { 'content-type': 'text/html' }).end('<html>maintenance</html>');
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }
    if (url.pathname.endsWith('/token') && request.method === 'POST') {
      const body = new URLSearchParams(await readBody(request));
      tokenRequests.push({ authorization: request.headers.authorization, body });
      const refreshing = body.get('grant_type') === 'refresh_token';
      const issued = refreshing ? { nonce: undefined, challenge: '' } : issuedCodes.get(body.get('code') ?? '');
      const verifier = body.get('code_verifier') ?? '';
      if (issued === undefined || (refreshing ? !issuedRefreshTokens.delete(body.get('refresh_token') ?? '') : createHash('sha256').update(verifier).digest('base64url') !== issued.challenge)) {
        response.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"invalid_grant"}');
        return;
      }
      if (overrides.delayMs) await new Promise(resolve => setTimeout(resolve, overrides.delayMs));
      if (overrides.disconnect) { request.socket.destroy(); return; }
      if (overrides.status !== undefined) {
        response.writeHead(overrides.status).end();
        return;
      }
      const now = seconds() + (overrides.issuerClockOffset ?? 0);
      const common = { iss: issuer, sub: 'subject-1', iat: now, exp: now + 300 };
      const idToken = await sign({
        ...common, aud: clientId, azp: clientId, typ: 'ID', nonce: issued.nonce, sid: 'keycloak-session',
        email: 'user@cea.local', name: 'Demo User', preferred_username: 'user@cea.local',
        cea_access_version: 1, cea_availability_version: 2, cea_account_version: 3, ...overrides.idToken,
      }, overrides.idTokenKey);
      const accessToken = await sign({ ...common, aud: clientId, azp: clientId, typ: 'Bearer', ...overrides.accessToken });
      const refreshToken = `refresh-token-${++refreshGeneration}`;
      issuedRefreshTokens.add(refreshToken);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({
        access_token: accessToken, token_type: 'Bearer', expires_in: 300, refresh_token: refreshToken, id_token: idToken,
      }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((accept) => issuerServer.listen(0, '127.0.0.1', accept));
  issuer = `http://127.0.0.1:${(issuerServer.address() as AddressInfo).port}/realms/test`;
});

afterAll(async () => {
  await new Promise((accept) => issuerServer?.close(accept));
});

type Example = {
  readonly origin: string;
  readonly server: Server;
  readonly setNow: (value: number | undefined) => void;
};

let example: Example | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  overrides = {};
  tokenRequests.length = 0;
  issuedCodes.clear();
  issuedRefreshTokens.clear();
  refreshGeneration = 0;
  if (example !== undefined) await new Promise((accept) => example!.server.close(accept));
  example = undefined;
});

async function startExample(
  options: { publicOrigin?: string; clockToleranceSeconds?: number; frontend?: RequestHandler } = {},
): Promise<Example> {
  const server = createServer();
  await new Promise<void>((accept) => server.listen(0, '127.0.0.1', accept));
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  let fixedNow: number | undefined;
  const provider = await discoverCeaProvider({
    issuer, clientId, clientSecret,
    ...(options.clockToleranceSeconds === undefined ? {} : { clockToleranceSeconds: options.clockToleranceSeconds }),
  });
  const publicOrigin = options.publicOrigin ?? origin;
  const sessions = createSessionCoordinator({
    provider, redirectUri: callbackUri(publicOrigin), sessions: createDevelopmentMemorySessionStore(),
    replayLedger: createDevelopmentMemoryReplayLedger(), lock: createDevelopmentMemoryLock(), now: () => fixedNow ?? Date.now(),
  });
  server.on('request', createExampleApp({
    publicOrigin, provider, sessions, ...(options.frontend === undefined ? {} : { frontend: options.frontend }),
  }));
  example = { origin, server, setNow: (value) => { fixedNow = value; } };
  return example;
}

/** A browser stand-in: keeps cookies, does not follow redirects. */
class Client {
  readonly cookies = new Map<string, string>();
  constructor(private readonly origin: string) {}

  async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) headers.set('cookie', [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    const response = await fetch(new URL(path, this.origin), { ...init, headers, redirect: 'manual' });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, value] = pair!.split('=') as [string, string];
      if (value === '' || /Expires=Thu, 01 Jan 1970/i.test(line)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  /** Starts a sign-in and returns the authorization request the browser would follow. */
  async startLogin(): Promise<URL> {
    const response = await this.request('/auth/login');
    expect(response.status).toBe(303);
    return new URL(response.headers.get('location')!);
  }
}

/** What the identity provider does after authentication: issue a code bound to the request. */
function authorize(authorizationUrl: URL): { code: string; state: string } {
  const code = `code-${issuedCodes.size + 1}`;
  issuedCodes.set(code, {
    nonce: authorizationUrl.searchParams.get('nonce')!,
    challenge: authorizationUrl.searchParams.get('code_challenge')!,
  });
  return { code, state: authorizationUrl.searchParams.get('state')! };
}

async function signIn(client: Client): Promise<Response> {
  const { code, state } = authorize(await client.startLogin());
  return client.request(`/auth/callback?${new URLSearchParams({ code, state })}`);
}

const location = (response: Response) => response.headers.get('location');

describe('before sign-in', () => {
  it('refuses the protected identity without a session and serves no tokens', async () => {
    const { origin } = await startExample();
    const response = await new Client(origin).request('/api/identity');

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'sessionRequired' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('starts an authorization-code request with PKCE S256, state and nonce', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    const response = await client.request('/auth/login');
    const url = new URL(location(response)!);

    expect(url.origin + url.pathname).toBe(`${issuer}/auth`);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: 'code', client_id: clientId, redirect_uri: `${origin}/auth/callback`,
      scope: 'openid email profile', code_challenge_method: 'S256',
    });
    for (const parameter of ['state', 'nonce', 'code_challenge']) {
      expect(url.searchParams.get(parameter)).toMatch(/^[\w-]{43}$/);
    }
    expect(url.searchParams.has('client_secret')).toBe(false);
    const cookie = response.headers.getSetCookie().find((line) => line.startsWith(`${loginCookie}=`));
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\//);
  });
});

describe('a valid callback', () => {
  it('creates an opaque session and releases the identity only through the backend', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    const callback = await signIn(client);

    expect(callback.status).toBe(303);
    expect(location(callback)).toBe('/identity');
    const cookie = callback.headers.getSetCookie().find((line) => line.startsWith(`${sessionCookie}=`))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).not.toMatch(/Max-Age|Expires/);
    expect(client.cookies.has(loginCookie)).toBe(false);
    // Confidential client: the secret goes to the token endpoint with the verifier.
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]!.authorization).toMatch(/^Basic /);
    expect(tokenRequests[0]!.body.get('code_verifier')).toMatch(/^[\w-]{43}$/);

    const identity = await client.request('/api/identity');
    expect(identity.status).toBe(200);
    const body = await identity.text();
    expect(JSON.parse(body)).toMatchObject({
      subject: 'subject-1', email: 'user@cea.local', name: 'Demo User', username: 'user@cea.local', issuer, clientId,
    });
    expect(body).not.toMatch(/refresh-token|eyJ/);
  });

  it('replaces an earlier session of the same browser', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    const first = client.cookies.get(sessionCookie)!;
    await signIn(client);

    const stale = new Client(origin);
    stale.cookies.set(sessionCookie, first);
    expect((await stale.request('/api/identity')).status).toBe(401);
    expect((await client.request('/api/identity')).status).toBe(200);
  });
});

describe('invalid callbacks create no session', () => {
  async function expectNoSession(client: Client, response: Response, notice: string) {
    expect(response.status).toBe(303);
    expect(location(response)).toBe(`/?signIn=${notice}`);
    expect(client.cookies.has(sessionCookie)).toBe(false);
    expect((await client.request('/api/identity')).status).toBe(401);
  }

  it('rejects a state that does not match the started sign-in without contacting the token endpoint', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    const { code } = authorize(await client.startLogin());

    await expectNoSession(client, await client.request(`/auth/callback?code=${code}&state=forged`), 'failed');
    expect(tokenRequests).toEqual([]);
  });

  it('keeps the pending sign-in usable after a forged state', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    const { code, state } = authorize(await client.startLogin());
    await expectNoSession(client, await client.request(`/auth/callback?code=${code}&state=forged`), 'failed');

    const genuine = await client.request(`/auth/callback?${new URLSearchParams({ code, state })}`);
    expect(location(genuine)).toBe('/identity');
    expect((await client.request('/api/identity')).status).toBe(200);
  });

  it('rejects a callback without the browser binding of the login cookie', async () => {
    const { origin } = await startExample();
    const starter = new Client(origin);
    const { code, state } = authorize(await starter.startLogin());
    const victim = new Client(origin);

    await expectNoSession(victim, await victim.request(`/auth/callback?${new URLSearchParams({ code, state })}`), 'failed');
    expect(tokenRequests).toEqual([]);
  });

  it('accepts each authorization response at most once', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    const login = client.cookies;
    const { code, state } = authorize(await client.startLogin());
    const replay = new Client(origin);
    replay.cookies.set(loginCookie, login.get(loginCookie)!);
    await client.request(`/auth/callback?${new URLSearchParams({ code, state })}`);

    await expectNoSession(replay, await replay.request(`/auth/callback?${new URLSearchParams({ code, state })}`), 'failed');
  });

  it('rejects an expired sign-in', async () => {
    const example = await startExample();
    const client = new Client(example.origin);
    const { code, state } = authorize(await client.startLogin());
    example.setNow(Date.now() + 11 * 60 * 1_000);

    await expectNoSession(client, await client.request(`/auth/callback?${new URLSearchParams({ code, state })}`), 'failed');
  });

  it('reports a declined registration (access_denied) without exchanging a code', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    const { state } = authorize(await client.startLogin());

    await expectNoSession(client, await client.request(`/auth/callback?error=access_denied&state=${state}`), 'accessDenied');
    expect(tokenRequests).toEqual([]);
  });

  it.each<[string, TokenOverrides]>([
    ['an ID token signed with another key', {}],
    ['an ID token with another nonce', { idToken: { nonce: 'other' } }],
    ['an ID token for another audience', { idToken: { aud: 'app-other' } }],
    ['an ID token from another issuer', { idToken: { iss: 'http://127.0.0.1:1/realms/other' } }],
    ['an expired ID token', { idToken: { exp: seconds() - 120, iat: seconds() - 420 } }],
    ['an access token for another audience', { accessToken: { aud: 'app-other' } }],
    ['an access token issued to another client', { accessToken: { azp: 'app-other' } }],
    ['an access token from another issuer', { accessToken: { iss: 'http://127.0.0.1:1/realms/other' } }],
    ['an expired access token', { accessToken: { exp: seconds() - 120, iat: seconds() - 420 } }],
    ['an access token of another subject', { accessToken: { sub: 'subject-2' } }],
    ['an ID token used as access token', { accessToken: { typ: 'ID' } }],
    ['a token endpoint error', { status: 400 }],
  ])('rejects %s', async (_name, tokenOverrides) => {
    overrides = _name.includes('another key') ? { idTokenKey: foreignKey } : tokenOverrides;
    const { origin } = await startExample();
    const client = new Client(origin);

    await expectNoSession(client, await signIn(client), 'failed');
  });

  it('reports an unavailable token endpoint as unavailable', async () => {
    overrides = { status: 503 };
    const { origin } = await startExample();
    const client = new Client(origin);
    const response = await signIn(client);

    expect(location(response)).toMatch(/^\/\?signIn=(unavailable|failed)$/);
    expect(client.cookies.has(sessionCookie)).toBe(false);
  });
});

describe('session expiry', () => {
  it('rotates a refresh token once for concurrent expired requests and uses the replacement next time', async () => {
    const example = await startExample();
    const client = new Client(example.origin);
    await signIn(client);
    const cookie = client.cookies.get(sessionCookie);
    example.setNow(Date.now() + 301_000);
    overrides = { accessToken: { exp: seconds() + 600 }, idToken: { exp: seconds() + 600 }, delayMs: 40 };
    const responses = await Promise.all(Array.from({ length: 8 }, () => client.request('/api/identity')));
    expect(responses.map(response => response.status)).toEqual(Array(8).fill(200));
    expect(tokenRequests).toHaveLength(2);
    expect(tokenRequests[1]!.body.get('refresh_token')).toBe('refresh-token-1');
    expect(client.cookies.get(sessionCookie)).toBe(cookie);
    example.setNow(Date.now() + 601_000);
    overrides = { accessToken: { exp: seconds() + 900 }, idToken: { exp: seconds() + 900 } };
    expect((await client.request('/api/identity')).status).toBe(200);
    expect(tokenRequests[2]!.body.get('refresh_token')).toBe('refresh-token-2');
  });

  it.each<[string, TokenOverrides]>([
    ['a reused or rejected refresh token', { status: 400 }],
    ['an unavailable provider', { status: 503 }],
    ['a lost response after rotation', { disconnect: true }],
    ['a forged ID token signature', {}],
    ['a foreign issuer', { accessToken: { iss: 'https://other.invalid' } }],
    ['another audience', { accessToken: { aud: 'other' } }],
    ['another subject', { idToken: { sub: 'other' }, accessToken: { sub: 'other' } }],
    ['another central session', { idToken: { sid: 'other' } }],
    ['expired replacement credentials', { accessToken: { exp: seconds() - 120 } }],
  ])('ends the session on %s and recovers only through a fresh sign-in', async (name, failure) => {
    const example = await startExample();
    const client = new Client(example.origin);
    await signIn(client);
    example.setNow(Date.now() + 301_000);
    overrides = name.includes('signature') ? { idTokenKey: foreignKey } : failure;
    const responses = await Promise.all([client.request('/api/identity'), client.request('/api/identity')]);
    expect(await Promise.all(responses.map(response => response.json()))).toEqual([
      { error: 'sessionExpired' }, { error: 'sessionExpired' },
    ]);
    expect(tokenRequests).toHaveLength(2);
    overrides = {};
    example.setNow(undefined);
    expect((await client.request('/api/identity')).status).toBe(401);
    expect(tokenRequests).toHaveLength(2); // Never retry credentials whose rotation outcome is unknown.
    await signIn(client);
    expect((await client.request('/api/identity')).status).toBe(200);
  });

  it('does not resurrect a session replaced by sign-in while refresh is in flight', async () => {
    const example = await startExample();
    const client = new Client(example.origin);
    await signIn(client);
    const old = new Client(example.origin);
    old.cookies.set(sessionCookie, client.cookies.get(sessionCookie)!);
    example.setNow(Date.now() + 301_000);
    overrides = { delayMs: 150, accessToken: { exp: seconds() + 600 }, idToken: { exp: seconds() + 600 } };
    const refreshing = old.request('/api/identity');
    while (tokenRequests.length < 2) await new Promise(resolve => setTimeout(resolve, 1));
    overrides = { accessToken: { exp: seconds() + 600 }, idToken: { exp: seconds() + 600 } };
    await signIn(client);
    expect(await (await refreshing).json()).toEqual({ error: 'sessionExpired' });
    expect((await client.request('/api/identity')).status).toBe(200);
    expect((await old.request('/api/identity')).status).toBe(401);
  });

  it('does not discard another session just because its access token needs refresh', async () => {
    const example = await startExample();
    const first = new Client(example.origin);
    await signIn(first);
    example.setNow(Date.now() + 301_000);
    overrides = { accessToken: { exp: seconds() + 600 }, idToken: { exp: seconds() + 600 } };
    await signIn(new Client(example.origin));
    expect((await first.request('/api/identity')).status).toBe(200);
  });

  it('ends an expired session when the provider rejects refresh and never revives it', async () => {
    const example = await startExample();
    const client = new Client(example.origin);
    await signIn(client);
    expect((await client.request('/api/identity')).status).toBe(200);

    const cookie = client.cookies.get(sessionCookie)!;
    overrides = { status: 400 };
    example.setNow(Date.now() + 301_000);
    const expired = await client.request('/api/identity');
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: 'sessionExpired' });
    expect(client.cookies.has(sessionCookie)).toBe(false);
    // The ended session stays ended, also once the clock no longer says so, and
    // a request that still carries its cookie learns that it expired.
    example.setNow(undefined);
    const resent = new Client(example.origin);
    resent.cookies.set(sessionCookie, cookie);
    expect(await (await resent.request('/api/identity')).json()).toEqual({ error: 'sessionExpired' });
  });

  it('answers concurrent requests of an expired session consistently', async () => {
    const example = await startExample();
    const client = new Client(example.origin);
    await signIn(client);
    example.setNow(Date.now() + 301_000);
    overrides = { status: 400 };

    const responses = await Promise.all([client.request('/api/identity'), client.request('/api/identity')]);
    expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
      { error: 'sessionExpired' }, { error: 'sessionExpired' },
    ]);
  });

  it('refuses a session whose access token the signing keys no longer accept as valid', async () => {
    overrides = { accessToken: { exp: seconds() + 2 } };
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    expect((await client.request('/api/identity')).status).toBe(200);

    overrides = { status: 400 };
    await new Promise((accept) => setTimeout(accept, 2_100));
    expect((await client.request('/api/identity')).status).toBe(401);
  });

  it('ignores a tampered session cookie', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    const [id, signature] = client.cookies.get(sessionCookie)!.split('.') as [string, string];
    const tampered = `${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    expect(tampered).not.toBe(signature);
    client.cookies.set(sessionCookie, `${id}.${tampered}`);

    expect(await (await client.request('/api/identity')).json()).toEqual({ error: 'sessionRequired' });
  });
});

describe('an unreachable signing-key endpoint', () => {
  it.each(keySetFailures)('reports a sign-in as unavailable when the key set answers %s', async (failure) => {
    overrides = { certs: failure };
    const { origin } = await startExample();
    const client = new Client(origin);
    const response = await signIn(client);

    expect(location(response)).toBe('/?signIn=unavailable');
    expect(client.cookies.has(sessionCookie)).toBe(false);
  });

  it.each(keySetFailures)('answers a logout delivery with 503 when the key set answers %s', async (failure) => {
    overrides = { certs: failure };
    const { origin } = await startExample();
    expect((await deliver(origin)).status).toBe(503);
  });

  it.each(keySetFailures)('keeps a session while the key set answers %s after the key cache expired', async (failure) => {
    overrides = { accessToken: { exp: seconds() + 3_600 }, idToken: { exp: seconds() + 3_600 } };
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    expect((await client.request('/api/identity')).status).toBe(200);

    // The cached signing keys are older than their maximum age of ten minutes.
    const later = Date.now() + 11 * 60 * 1_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    overrides = { certs: failure };
    const unavailable = await client.request('/api/identity');
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: 'providerUnavailable' });
    expect(client.cookies.has(sessionCookie)).toBe(true);

    overrides = {};
    expect((await client.request('/api/identity')).status).toBe(200);
  });
});

describe('CSRF protection', () => {
  it.each<[string, Record<string, string>]>([
    ['without origin and header', {}],
    ['from another origin', { origin: 'http://attacker.test', 'x-cea-example-csrf': '1' }],
    ['without the custom header', { origin: '' }],
  ])('rejects a state-changing request %s', async (_name, headers) => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    const sent = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, value || origin]));

    const response = await client.request('/api/identity', { method: 'POST', headers: sent });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'csrfRejected' });
  });

  it('lets a same-origin request with the header reach routing', async () => {
    const { origin } = await startExample();
    const response = await new Client(origin).request('/api/identity', {
      method: 'POST', headers: { origin, 'x-cea-example-csrf': '1' },
    });
    expect(response.status).toBe(404);
  });
});

describe('logout', () => {
  it('accepts a signed server notification without browser CSRF headers and ends only its addressed session', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    const other = new Client(origin);
    overrides = { idToken: { sid: 'other-session' } };
    await signIn(other);
    const token = await sign({ iss: issuer, aud: clientId, iat: seconds(), exp: seconds() + 120,
      jti: 'logout-1', sid: 'keycloak-session', events: { 'http://schemas.openid.net/event/backchannel-logout': {} } });
    const delivered = await fetch(`${origin}/auth/backchannel-logout`, { method: 'POST', body: new URLSearchParams({ logout_token: token }) });
    expect(delivered.status).toBe(200);
    expect((await client.request('/api/identity')).status).toBe(401);
    expect((await other.request('/api/identity')).status).toBe(200);
  });
});

const logoutClaims = () => ({ iss: issuer, aud: clientId, iat: seconds(), exp: seconds() + 120,
  jti: 'logout-test', sid: 'keycloak-session', sub: 'subject-1',
  events: { 'http://schemas.openid.net/event/backchannel-logout': {} } });
async function deliver(origin: string, claims: Record<string, unknown> = {}, key?: CryptoKey, header?: { typ?: string }): Promise<Response> {
  return fetch(`${origin}/auth/backchannel-logout`, { method: 'POST',
    body: new URLSearchParams({ logout_token: await sign({ ...logoutClaims(), ...claims }, key, header) }) });
}

describe('logout token type', () => {
  it('accepts the logout+jwt type that Keycloak and the CEA extension send', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    expect((await deliver(origin, {}, undefined, { typ: 'logout+jwt' })).status).toBe(200);
    expect((await client.request('/api/identity')).status).toBe(401);
  });

  it('accepts a logout token without typ header', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    expect((await deliver(origin)).status).toBe(200);
    expect((await client.request('/api/identity')).status).toBe(401);
  });

  it.each(['JWT', 'at+jwt', 'secevent+jwt'])('rejects a logout token with typ %s and keeps the session', async typ => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    expect((await deliver(origin, {}, undefined, { typ })).status).toBe(400);
    expect((await client.request('/api/identity')).status).toBe(200);
  });
});

describe('clock tolerance', () => {
  it('accepts tokens that expired within the tolerance of the default 30 seconds', async () => {
    const { origin } = await startExample();
    overrides = { issuerClockOffset: -310 }; // exp lies 10 seconds in the past
    const callback = await signIn(new Client(origin));
    expect(callback.status).toBe(303);
    expect(location(callback)).toBe('/identity');
  });

  it('rejects tokens that expired beyond the tolerance', async () => {
    const { origin } = await startExample();
    overrides = { issuerClockOffset: -345 }; // exp lies 45 seconds in the past
    const client = new Client(origin);
    const callback = await signIn(client);
    expect(location(callback)).toBe('/?signIn=failed');
    expect(client.cookies.has(sessionCookie)).toBe(false);
  });

  it('applies a configured tolerance', async () => {
    const { origin } = await startExample({ clockToleranceSeconds: 0 });
    overrides = { issuerClockOffset: -310 };
    expect(location(await signIn(new Client(origin)))).toBe('/?signIn=failed');
  });

  it('accepts a logout token issued slightly in the future and rejects one beyond the tolerance', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    expect((await deliver(origin, { iat: seconds() + 60, exp: seconds() + 180 })).status).toBe(400);
    expect((await client.request('/api/identity')).status).toBe(200);
    expect((await deliver(origin, { iat: seconds() + 20, exp: seconds() + 140 })).status).toBe(200);
    expect((await client.request('/api/identity')).status).toBe(401);
  });
});

describe('security headers', () => {
  it('sets a content security policy and no HSTS over plain HTTP', async () => {
    const { origin } = await startExample();
    const response = await new Client(origin).request('/_example/ready');
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    expect(response.headers.get('strict-transport-security')).toBeNull();
  });

  it('sets HSTS when the public origin uses HTTPS', async () => {
    const { server } = await startExample({ publicOrigin: 'https://reference.example' });
    const response = await fetch(`http://localhost:${(server.address() as AddressInfo).port}/_example/ready`);
    expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
  });
});

describe('malformed requests', () => {
  /** A stack frame, an absolute file path or Express's HTML error page. */
  const leaksDetail = (text: string): boolean =>
    /\bat\s|node_modules|<pre>|[/\\][\w.-]+\.(?:[cm]?js|ts)\b/.test(text) || text.includes(process.cwd());

  it.each<[string, RequestInit]>([
    ['an unknown charset', {
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=x-unknown' }, body: 'logout_token=a',
    }],
    ['an oversized body', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `logout_token=${'a'.repeat(32 * 1_024)}`,
    }],
  ])('answers a back-channel logout with %s with 400 and no detail, and logs the error', async (_name, init) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { origin } = await startExample();
    const response = await fetch(`${origin}/auth/backchannel-logout`, { method: 'POST', ...init });
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(text).toBe('');
    expect(logged).toHaveBeenCalled();
  });

  it('answers an undecodable path with its status and a JSON error without detail, and logs the error', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { origin } = await startExample();
    const response = await fetch(`${origin}/auth/%E0%A4%A`);
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(JSON.parse(text)).toEqual({ error: 'badRequest' });
    expect(leaksDetail(text)).toBe(false);
    expect(logged).toHaveBeenCalled();
  });

  it('answers a failing frontend with 500 and a JSON error without detail', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { origin } = await startExample({ frontend: () => { throw new Error(`failure in ${process.cwd()}/frontend.ts`); } });
    const response = await fetch(`${origin}/identity`);
    const text = await response.text();
    expect(response.status).toBe(500);
    expect(JSON.parse(text)).toEqual({ error: 'internalError' });
    expect(leaksDetail(text)).toBe(false);
    expect(logged).toHaveBeenCalled();
  });
});

describe('version-guarded notifications', () => {
  it.each(['access', 'availability', 'account'] as const)('preserves restored %s sessions with the same central sid and handles repeated delivery', async kind => {
    const { origin } = await startExample();
    const old = new Client(origin);
    await signIn(old);
    const restored = new Client(origin);
    overrides = { idToken: { [`cea_${kind}_version`]: 10 } };
    await signIn(restored);
    const claims = { [`cea_${kind}_version_boundary`]: 5 };
    expect((await deliver(origin, claims)).status).toBe(200);
    expect((await old.request('/api/identity')).status).toBe(401);
    expect((await restored.request('/api/identity')).status).toBe(200);
    expect((await deliver(origin, claims)).status).toBe(200);
    expect((await restored.request('/api/identity')).status).toBe(200);
  });

  it('requires every supplied boundary and fails safe for missing session versions', async () => {
    const { origin } = await startExample();
    const preserved = new Client(origin);
    await signIn(preserved); // access 1, availability 2, account 3
    expect((await deliver(origin, { cea_access_version_boundary: 2, cea_account_version_boundary: 3 })).status).toBe(200);
    expect((await preserved.request('/api/identity')).status).toBe(200);
    overrides = { idToken: { cea_access_version: undefined, cea_availability_version: undefined, cea_account_version: undefined } };
    const legacy = new Client(origin);
    await signIn(legacy);
    expect((await deliver(origin, { jti: 'all-missing', cea_access_version_boundary: 2,
      cea_availability_version_boundary: 3, cea_account_version_boundary: 4 })).status).toBe(200);
    expect((await legacy.request('/api/identity')).status).toBe(401);
  });

  it('uses sub only when sid is absent and ordinary logout ignores versions', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    expect((await deliver(origin, { sid: 'other', sub: 'subject-1' })).status).toBe(200);
    expect((await client.request('/api/identity')).status).toBe(200);
    expect((await deliver(origin, { jti: 'subject-only', sid: undefined })).status).toBe(200);
    expect((await client.request('/api/identity')).status).toBe(401);
  });

  it.each<[string, Record<string, unknown>]>([
    ['signature', {}], ['issuer', { iss: 'https://other.invalid' }], ['audience', { aud: 'other' }],
    ['event', { events: {} }], ['event value', { events: { 'http://schemas.openid.net/event/backchannel-logout': true } }],
    ['selection', { sid: undefined, sub: undefined }], ['sid', { sid: '' }], ['sub', { sub: 1 }],
    ['nonce', { nonce: 'forbidden' }], ['expiry', { exp: 1 }], ['iat', { iat: 9999999999 }],
    ['jti', { jti: '' }], ['missing iat', { iat: undefined }], ['missing exp', { exp: undefined }],
    ['access boundary', { cea_access_version_boundary: 0 }], ['availability boundary', { cea_availability_version_boundary: '3' }],
    ['account boundary', { cea_account_version_boundary: null }],
  ])('refuses invalid %s without changing a session', async (name, claims) => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    expect((await deliver(origin, claims, name === 'signature' ? foreignKey : undefined)).status).toBe(400);
    expect((await client.request('/api/identity')).status).toBe(200);
  });

  it('does not resurrect a session ended while refresh is in flight', async () => {
    const example = await startExample();
    const client = new Client(example.origin);
    await signIn(client);
    example.setNow(Date.now() + 301_000);
    overrides = { delayMs: 200, idToken: { exp: seconds() + 600 }, accessToken: { exp: seconds() + 600 } };
    const refreshing = client.request('/api/identity');
    await new Promise(resolve => setTimeout(resolve, 40));
    expect((await deliver(example.origin)).status).toBe(200);
    expect((await refreshing).status).toBe(401);
    expect((await client.request('/api/identity')).status).toBe(401);
  });
});

describe('browser sign-out', () => {
  it('requires CSRF protection, clears local credentials and redirects to provider logout without exposing tokens', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    await signIn(client);
    expect((await client.request('/auth/logout', { method: 'POST' })).status).toBe(403);
    expect((await client.request('/api/identity')).status).toBe(200);
    const response = await client.request('/auth/logout', { method: 'POST', headers: { origin, 'X-CEA-Example-CSRF': '1' } });
    expect(response.status).toBe(200);
    const url = new URL((await response.json()).redirectTo);
    expect(url.href).toContain(`${issuer}/logout`);
    expect(url.searchParams.get('client_id')).toBe(clientId);
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe(`${origin}/`);
    expect(url.searchParams.has('id_token_hint')).toBe(false);
    expect((await client.request('/api/identity')).status).toBe(401);
  });
});

describe('logout racing sign-in completion', () => {
  it('refuses old-version credentials whose callback finishes after the addressed logout', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    overrides = { delayMs: 200 };
    const callback = signIn(client);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect((await deliver(origin, { cea_access_version_boundary: 2 })).status).toBe(200);
    await callback;
    expect((await client.request('/api/identity')).status).toBe(401);
    overrides = { idToken: { cea_access_version: 3 } };
    await signIn(client);
    expect((await client.request('/api/identity')).status).toBe(200);
  });
});

describe('local logout racing sign-in completion', () => {
  it('cancels the browser transaction independently of provider logout delivery', async () => {
    const { origin } = await startExample();
    const client = new Client(origin);
    overrides = { delayMs: 200 };
    const callback = signIn(client);
    await new Promise(resolve => setTimeout(resolve, 40));
    expect((await client.request('/auth/logout', { method: 'POST', headers: { origin, 'X-CEA-Example-CSRF': '1' } })).status).toBe(200);
    await callback;
    expect((await client.request('/api/identity')).status).toBe(401);
    overrides = {};
    await signIn(client);
    expect((await client.request('/api/identity')).status).toBe(200);
  });
});
