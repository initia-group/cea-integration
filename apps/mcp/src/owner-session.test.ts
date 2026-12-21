import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createCeaApi } from './cea-api.js';
import { createCredentialStore, type Credential, type CredentialStore } from './credentials.js';
import { createOwnerSession } from './owner-session.js';
import { removeDirectories, scratchDirectory } from './testing/harness.js';
import { startTestIssuer, type TestIssuer } from './testing/test-issuer.js';

// Two server processes of one user share the credential file. The test plays
// the other process itself through the file's lock, so that it can force the
// interleaving of a refresh that another process wins with a token CEA rejects.

const ceaBaseUrl = 'https://cea.example.test';
let issuer: TestIssuer;
let api: Server;
let apiUrl: string;
/** Access tokens the stand-in CEA API rejects, as CEA rejects an access token that has expired. */
const rejectedTokens = new Set<string>();

beforeAll(async () => {
  issuer = await startTestIssuer();
  issuer.user = { subject: 'a0000000-0000-4000-8000-000000000002', email: 'user@cea.local' };
  api = createServer((request, response) => {
    const token = request.headers.authorization?.replace(/^Bearer /, '') ?? '';
    request.resume();
    if (rejectedTokens.has(token)) {
      response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalidToken' }));
    } else {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: { viewer: { identity: { accountId: 'demo-user' } } } }));
    }
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const address = api.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  apiUrl = `http://127.0.0.1:${address.port}/graphql`;
});
afterAll(async () => {
  await new Promise((resolve) => api.close(resolve));
  await issuer.close();
});
afterEach(() => {
  rejectedTokens.clear();
  removeDirectories();
});

const tokenEndpoint = () => `${issuer.issuer}/protocol/openid-connect/token`;

async function tokenGrant(parameters: Record<string, string>): Promise<{ accessToken: string; refreshToken: string }> {
  const response = await fetch(tokenEndpoint(), { method: 'POST', body: new URLSearchParams({ client_id: 'cea-mcp', ...parameters }) });
  const body = await response.json() as { access_token: string; refresh_token: string };
  if (!response.ok) throw new Error(`Token request failed with HTTP ${response.status}`);
  return { accessToken: body.access_token, refreshToken: body.refresh_token };
}

/** Signs in at the test issuer as the MCP server does, without a browser. */
async function signedInCredential(): Promise<Credential> {
  const verifier = 'v'.repeat(43);
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
  const redirectUri = 'http://127.0.0.1:1/callback';
  const authorization = new URL(`${issuer.issuer}/protocol/openid-connect/auth`);
  authorization.search = new URLSearchParams({
    response_type: 'code', client_id: 'cea-mcp', redirect_uri: redirectUri, state: 's',
    code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  const redirect = await fetch(authorization, { redirect: 'manual' });
  const code = new URL(redirect.headers.get('location') ?? '').searchParams.get('code') ?? '';
  const tokens = await tokenGrant({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });
  return {
    issuer: issuer.issuer, clientId: 'cea-mcp', apiUrl, tokenEndpoint: tokenEndpoint(), endSessionEndpoint: undefined,
    accessToken: tokens.accessToken, accessTokenExpiresAt: 0, refreshToken: tokens.refreshToken,
    account: { accountId: 'demo-user', email: 'user@cea.local' },
  };
}

/** The credential store, reporting each completed read so that the test can order the next step after it. */
function observedStore(store: CredentialStore) {
  const waiting: ((credential: Credential | undefined) => void)[] = [];
  return {
    store: {
      ...store,
      async read(url: string) {
        const credential = await store.read(url);
        waiting.shift()?.(credential);
        return credential;
      },
    } satisfies CredentialStore,
    nextRead: () => new Promise<Credential | undefined>((resolve) => { waiting.push(resolve); }),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('owner session', () => {
  it('never reuses a rejected access token when another server process won the refresh', async () => {
    const shared = createCredentialStore(scratchDirectory('owner-session'));
    const { store, nextRead } = observedStore(shared);
    const expired = await signedInCredential();
    await shared.save(ceaBaseUrl, expired);
    const session = createOwnerSession({ ceaBaseUrl, store, browser: undefined, readAccount: async () => ({ accountId: 'demo-user' }), log: () => {} });
    const ceaApi = createCeaApi(session);
    const query = '{ viewer { identity { accountId } } }';

    // The other process holds the lock while it rotates the refresh token.
    const locked = deferred();
    const release = deferred();
    const otherProcess = shared.exclusively(async () => {
      locked.resolve();
      await release.promise;
    });
    await locked.promise;

    // This process reads the expired credential and waits for the lock to refresh it.
    const firstRead = nextRead();
    const first = ceaApi.request(query);
    expect(await firstRead).toEqual(expired);

    // The other process rotates the refresh token; CEA rejects the access token it received.
    const rotated = await tokenGrant({ grant_type: 'refresh_token', refresh_token: expired.refreshToken });
    await shared.save(ceaBaseUrl, { ...expired, ...rotated, accessTokenExpiresAt: Date.now() + 300_000 });
    rejectedTokens.add(rotated.accessToken);

    // A second request uses the rotated token, is rejected and asks for a refresh while the first one still waits.
    const reads = [nextRead(), nextRead()];
    const second = ceaApi.request(query);
    await Promise.all(reads);
    release.resolve();
    await otherProcess;

    expect(await Promise.allSettled([first, second])).toEqual([
      { status: 'fulfilled', value: { viewer: { identity: { accountId: 'demo-user' } } } },
      { status: 'fulfilled', value: { viewer: { identity: { accountId: 'demo-user' } } } },
    ]);
    const stored = await shared.read(ceaBaseUrl);
    expect(stored?.accessToken).not.toBe(rotated.accessToken);
    expect(await issuer.refresh(stored!.refreshToken)).toBe(200);
  });

  it('lets a queued refresh run after the refresh before it failed', async () => {
    const shared = createCredentialStore(scratchDirectory('owner-session-failed'));
    const expired = await signedInCredential();
    await shared.save(ceaBaseUrl, expired);
    let lockAttempts = 0;
    const store: CredentialStore = {
      ...shared,
      exclusively(work) {
        lockAttempts += 1;
        return lockAttempts === 1 ? Promise.reject(new Error('lock unavailable')) : shared.exclusively(work);
      },
    };
    const session = createOwnerSession({ ceaBaseUrl, store, browser: undefined, readAccount: async () => ({ accountId: 'demo-user' }), log: () => {} });

    // Which of the two calls reaches the lock first depends on which read of the credential file
    // completes first, so the test checks one failed and one later refresh, not their order.
    const results = await Promise.allSettled([session.access(), session.access()]);

    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([{ reason: { message: 'lock unavailable' } }]);
    expect(results.filter((result) => result.status === 'fulfilled')).toMatchObject([{ value: { apiUrl } }]);
    expect(lockAttempts).toBe(2);
    const stored = await shared.read(ceaBaseUrl);
    expect(stored?.refreshToken).not.toBe(expired.refreshToken);
    expect(await issuer.refresh(stored!.refreshToken)).toBe(200);
  });
});
