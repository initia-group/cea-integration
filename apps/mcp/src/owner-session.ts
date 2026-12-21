import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { openBrowser } from './browser.js';
import { discoverIssuer, readIntegrationMetadata } from './cea-endpoints.js';
import type { Credential, CredentialStore } from './credentials.js';
import { CeaMcpError } from './errors.js';

/** How long sign-in waits for the browser to return to the loopback callback. */
export const signInTimeoutMs = 5 * 60_000;
/** Access tokens are refreshed this long before they expire. */
const expiryMargin = 30_000;

type TokenResponse = { readonly accessToken: string; readonly refreshToken: string; readonly expiresAt: number };

export type Account = { readonly accountId: string; readonly email?: string };

/** Verifies a fresh access token with CEA and returns the linked account. */
export type ReadAccount = (apiUrl: string, accessToken: string) => Promise<Account>;

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

/** The `email` claim of an access token, decoded for display only; CEA verifies the token. */
function emailOf(accessToken: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { email?: unknown };
    return typeof payload.email === 'string' ? payload.email : undefined;
  } catch {
    return undefined;
  }
}

async function tokenRequest(tokenEndpoint: string, parameters: Record<string, string>): Promise<TokenResponse | 'invalidGrant'> {
  let response: Response;
  try {
    response = await fetch(tokenEndpoint, {
      method: 'POST',
      body: new URLSearchParams(parameters),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new CeaMcpError('ceaUnavailable', 'The CEA identity provider is not reachable.');
  }
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (response.status === 400 && body['error'] === 'invalid_grant') return 'invalidGrant';
  if (!response.ok || typeof body['access_token'] !== 'string' || typeof body['refresh_token'] !== 'string') {
    throw new CeaMcpError('ceaUnavailable', `The CEA identity provider answered HTTP ${response.status}.`);
  }
  const expiresIn = typeof body['expires_in'] === 'number' ? body['expires_in'] : 60;
  return { accessToken: body['access_token'], refreshToken: body['refresh_token'], expiresAt: Date.now() + expiresIn * 1_000 };
}

/** Starts the loopback receiver on 127.0.0.1 with a free port (RFC 8252). */
async function startLoopback(): Promise<{ server: Server; redirectUri: string }> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return { server, redirectUri: `http://127.0.0.1:${address.port}/callback` };
}

function page(title: string, text: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>` +
    `<body style="font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem"><h1>${title}</h1><p>${text}</p></body></html>`;
}

/** Waits for the authorization response at the loopback callback; accepts exactly one response with the expected state. */
function awaitCallback(server: Server, state: string): Promise<{ code: string } | { error: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CeaMcpError('signInTimedOut',
      'Sign-in was not completed in the browser within 5 minutes. Call sign_in again.')), signInTimeoutMs);
    server.on('request', (request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
        response.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
        return;
      }
      clearTimeout(timer);
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      if (code !== null && error === null) {
        response.end(page('Signed in to CEA', 'You can close this tab and return to your assistant.'));
        resolve({ code });
      } else {
        response.end(page('CEA sign-in not completed', 'You can close this tab and return to your assistant.'));
        resolve({ error: error ?? 'invalid_response' });
      }
    });
  });
}

/**
 * The owner's sign-in at one CEA installation (ADR 0007): browser sign-in
 * with the public client from the integration metadata, PKCE S256 and a
 * loopback redirect; refresh with rotation; sign-out that ends the identity
 * provider session. Refreshes are serialized within the process and, through
 * the credential file's lock, across the user's server processes.
 */
export function createOwnerSession(options: {
  readonly ceaBaseUrl: string;
  readonly store: CredentialStore;
  readonly browser: string | undefined;
  readonly readAccount: ReadAccount;
  readonly log: (message: string) => void;
}) {
  const { ceaBaseUrl, store } = options;
  let refreshing: Promise<unknown> = Promise.resolve();

  async function endIdentityProviderSession(credential: Pick<Credential, 'clientId' | 'refreshToken' | 'endSessionEndpoint'>): Promise<boolean> {
    if (credential.endSessionEndpoint === undefined) return false;
    try {
      // Keycloak ends the session for a POST with the client's refresh token.
      const response = await fetch(credential.endSessionEndpoint, {
        method: 'POST',
        body: new URLSearchParams({ client_id: credential.clientId, refresh_token: credential.refreshToken }),
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      return response.ok;
    } catch {
      return false;
    }
  }

  async function signIn(): Promise<Account> {
    const metadata = await readIntegrationMetadata(ceaBaseUrl);
    const endpoints = await discoverIssuer(metadata.issuer);
    const { server, redirectUri } = await startLoopback();
    try {
      const state = base64url(randomBytes(32));
      const verifier = base64url(randomBytes(32));
      const authorization = new URL(endpoints.authorizationEndpoint);
      authorization.search = new URLSearchParams({
        response_type: 'code',
        client_id: metadata.mcpClientId,
        redirect_uri: redirectUri,
        scope: 'openid email',
        state,
        code_challenge: base64url(createHash('sha256').update(verifier).digest()),
        code_challenge_method: 'S256',
      }).toString();
      const callback = awaitCallback(server, state);
      options.log(`Sign in to CEA in your browser. If it did not open, visit: ${authorization.href}`);
      openBrowser(authorization.href, options.browser);
      const response = await callback;
      if ('error' in response) {
        throw new CeaMcpError(response.error === 'access_denied' ? 'signInDenied' : 'signInFailed',
          response.error === 'access_denied'
            ? 'The sign-in was cancelled or denied at the CEA identity provider.'
            : `The CEA identity provider answered ${response.error}.`);
      }
      const tokens = await tokenRequest(endpoints.tokenEndpoint, {
        grant_type: 'authorization_code',
        client_id: metadata.mcpClientId,
        code: response.code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      });
      if (tokens === 'invalidGrant') throw new CeaMcpError('signInFailed', 'The sign-in could not be completed. Call sign_in again.');
      const pending = { clientId: metadata.mcpClientId, refreshToken: tokens.refreshToken, endSessionEndpoint: endpoints.endSessionEndpoint };
      let account: Account;
      try {
        account = await options.readAccount(metadata.apiUrl, tokens.accessToken);
      } catch (error) {
        await endIdentityProviderSession(pending);
        throw error;
      }
      const email = emailOf(tokens.accessToken);
      const signedIn = { ...account, ...(email === undefined ? {} : { email }) };
      await store.exclusively(() => store.save(ceaBaseUrl, {
        issuer: metadata.issuer,
        clientId: metadata.mcpClientId,
        apiUrl: metadata.apiUrl,
        tokenEndpoint: endpoints.tokenEndpoint,
        endSessionEndpoint: endpoints.endSessionEndpoint,
        accessToken: tokens.accessToken,
        accessTokenExpiresAt: tokens.expiresAt,
        refreshToken: tokens.refreshToken,
        account: signedIn,
      }));
      return signedIn;
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }

  /**
   * Refreshes under the credential file's lock, so that server processes of
   * the same user never present one refresh token twice: a process that finds
   * the token rotated by another one uses the stored result, unless it holds
   * the access token CEA just rejected.
   */
  function refresh(stale: Credential, rejectedAccessToken: string | undefined): Promise<Credential> {
    return store.exclusively(async () => {
      const current = await store.read(ceaBaseUrl);
      if (current === undefined) throw signInRequired();
      if (current.refreshToken !== stale.refreshToken && current.accessToken !== rejectedAccessToken) return current;
      const tokens = await tokenRequest(current.tokenEndpoint, {
        grant_type: 'refresh_token', client_id: current.clientId, refresh_token: current.refreshToken,
      });
      if (tokens === 'invalidGrant') {
        await store.remove(ceaBaseUrl);
        throw signInRequired();
      }
      const refreshed = { ...current, accessToken: tokens.accessToken, accessTokenExpiresAt: tokens.expiresAt, refreshToken: tokens.refreshToken };
      await store.save(ceaBaseUrl, refreshed);
      return refreshed;
    });
  }

  /**
   * Queues the refresh behind the refreshes this process already runs instead
   * of joining one of them: a running refresh may return the very credential
   * whose access token CEA has rejected in the meantime.
   */
  function serializedRefresh(stale: Credential, rejectedAccessToken: string | undefined): Promise<Credential> {
    const queued = refreshing.catch(() => undefined).then(() => refresh(stale, rejectedAccessToken));
    refreshing = queued;
    return queued;
  }

  return {
    signIn,
    /** The stored account without contacting CEA, or undefined when signed out. */
    async storedAccount(): Promise<Account | undefined> {
      return (await store.read(ceaBaseUrl))?.account;
    },
    /**
     * A valid access token and the API URL; refreshes when needed.
     * `rejectedAccessToken` is a token CEA rejected: the answer never carries it again.
     */
    async access(rejectedAccessToken?: string): Promise<{ accessToken: string; apiUrl: string }> {
      let credential = await store.read(ceaBaseUrl);
      if (credential === undefined) throw signInRequired();
      if (credential.accessToken === rejectedAccessToken || credential.accessTokenExpiresAt - expiryMargin <= Date.now()) {
        credential = await serializedRefresh(credential, rejectedAccessToken);
      }
      return { accessToken: credential.accessToken, apiUrl: credential.apiUrl };
    },
    /** Forgets the credential without contacting the identity provider. */
    async forget(): Promise<void> {
      await store.exclusively(() => store.remove(ceaBaseUrl));
    },
    /** Deletes the credential and ends the identity-provider session; reports whether one was ended. */
    async signOut(): Promise<{ wasSignedIn: boolean; identityProviderSessionEnded: boolean }> {
      const credential = await store.exclusively(async () => {
        const stored = await store.read(ceaBaseUrl);
        if (stored !== undefined) await store.remove(ceaBaseUrl);
        return stored;
      });
      if (credential === undefined) return { wasSignedIn: false, identityProviderSessionEnded: false };
      return { wasSignedIn: true, identityProviderSessionEnded: await endIdentityProviderSession(credential) };
    },
  };
}

export type OwnerSession = ReturnType<typeof createOwnerSession>;

export function signInRequired(): CeaMcpError {
  return new CeaMcpError('signInRequired',
    'You are not signed in to CEA, or your CEA sign-in has ended. Call sign_in; it opens the browser.');
}
