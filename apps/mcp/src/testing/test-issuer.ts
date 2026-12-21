import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/** The person the issuer signs in at its next authorization request. */
export type TestUser = {
  readonly subject: string;
  readonly email: string;
  readonly emailVerified?: boolean;
};

type Session = { readonly id: string; readonly user: TestUser; ended: boolean };
type Grant = { readonly session: Session; readonly redirectUri: string; readonly challenge: string; used: boolean };
type RefreshToken = { readonly session: Session; used: boolean };

/**
 * An in-process OIDC provider standing in for CEA's Keycloak towards the CEA
 * MCP server and the test-mode API. It serves the public client `cea-mcp` as
 * the realm does (ADR 0007): authorization code with PKCE S256 and a loopback
 * redirect on 127.0.0.1 with any port, access tokens with audience `cea-api`,
 * rotating refresh tokens and Keycloak's non-browser logout (POST to the
 * end-session endpoint with `client_id` and `refresh_token`). The
 * authorization endpoint consents automatically for {@link TestIssuer.user}.
 */
export type TestIssuer = {
  readonly issuer: string;
  /** Signed in at the next authorization request; `access_denied` when undefined. */
  user: TestUser | undefined;
  /** Lifetime of issued access tokens in seconds. */
  accessTokenLifetime: number;
  /** Authorization requests received, for tests that check the request itself. */
  readonly authorizationRequests: URL[];
  /** Asks the token endpoint as a client would; tests use it to probe credentials left on disk. */
  refresh(refreshToken: string): Promise<number>;
  close(): Promise<void>;
};

const clientId = 'cea-mcp';
const loopbackCallback = /^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/;

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function formOf(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

export async function startTestIssuer(): Promise<TestIssuer> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID();
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  const grants = new Map<string, Grant>();
  const refreshTokens = new Map<string, RefreshToken>();

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => json(response, 500, { error: 'server_error' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  const issuer = `http://127.0.0.1:${address.port}/realms/cea`;
  const endpoint = (path: string) => `${issuer}/protocol/openid-connect/${path}`;

  const state: TestIssuer = {
    issuer,
    user: undefined,
    accessTokenLifetime: 300,
    authorizationRequests: [],
    async refresh(refreshToken) {
      const response = await fetch(endpoint('token'), {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken }),
      });
      await response.body?.cancel();
      return response.status;
    },
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };

  function jwt(claims: Record<string, unknown>): string {
    const unsigned = `${base64url({ alg: 'RS256', typ: 'JWT', kid })}.${base64url(claims)}`;
    return `${unsigned}.${sign('sha256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
  }

  function tokens(session: Session) {
    const now = Math.floor(Date.now() / 1000);
    const { subject, email, emailVerified = true } = session.user;
    const common = { iss: issuer, sub: subject, iat: now, sid: session.id, email, email_verified: emailVerified };
    const refreshToken = randomBytes(32).toString('base64url');
    refreshTokens.set(refreshToken, { session, used: false });
    return {
      token_type: 'Bearer',
      expires_in: state.accessTokenLifetime,
      access_token: jwt({ ...common, jti: randomUUID(), exp: now + state.accessTokenLifetime, aud: ['cea-api'], azp: clientId, typ: 'Bearer', scope: 'openid email' }),
      id_token: jwt({ ...common, exp: now + 300, aud: clientId, azp: clientId, typ: 'ID' }),
      refresh_token: refreshToken,
      scope: 'openid email',
    };
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', issuer);
    switch (url.pathname) {
      case '/realms/cea/.well-known/openid-configuration':
        return json(response, 200, {
          issuer,
          authorization_endpoint: endpoint('auth'),
          token_endpoint: endpoint('token'),
          end_session_endpoint: endpoint('logout'),
          revocation_endpoint: endpoint('revoke'),
          jwks_uri: endpoint('certs'),
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'none'],
        });
      case '/realms/cea/protocol/openid-connect/certs':
        return json(response, 200, { keys: [jwk] });
      case '/realms/cea/protocol/openid-connect/auth':
        return authorize(url, response);
      case '/realms/cea/protocol/openid-connect/token':
        return token(await formOf(request), response);
      case '/realms/cea/protocol/openid-connect/logout':
        return logout(await formOf(request), response);
      default:
        return json(response, 404, { error: 'not_found' });
    }
  }

  function authorize(url: URL, response: ServerResponse): void {
    state.authorizationRequests.push(url);
    const parameter = (name: string) => url.searchParams.get(name) ?? '';
    const redirectUri = parameter('redirect_uri');
    if (parameter('client_id') !== clientId || !loopbackCallback.test(redirectUri)) {
      return json(response, 400, { error: 'invalid_redirect_uri' });
    }
    const target = new URL(redirectUri);
    target.searchParams.set('state', parameter('state'));
    if (parameter('response_type') !== 'code' || parameter('code_challenge_method') !== 'S256' || parameter('code_challenge') === '') {
      target.searchParams.set('error', 'invalid_request');
    } else if (state.user === undefined) {
      target.searchParams.set('error', 'access_denied');
    } else {
      const code = randomBytes(16).toString('base64url');
      grants.set(code, {
        session: { id: randomUUID(), user: state.user, ended: false },
        redirectUri,
        challenge: parameter('code_challenge'),
        used: false,
      });
      target.searchParams.set('code', code);
    }
    response.writeHead(302, { location: target.href }).end();
  }

  function token(form: URLSearchParams, response: ServerResponse): void {
    if (form.get('client_id') !== clientId) return json(response, 401, { error: 'invalid_client' });
    if (form.get('grant_type') === 'authorization_code') {
      const grant = grants.get(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      if (grant === undefined || grant.used || grant.redirectUri !== form.get('redirect_uri') ||
          createHash('sha256').update(verifier).digest('base64url') !== grant.challenge) {
        return json(response, 400, { error: 'invalid_grant' });
      }
      grant.used = true;
      return json(response, 200, tokens(grant.session));
    }
    if (form.get('grant_type') === 'refresh_token') {
      const refresh = refreshTokens.get(form.get('refresh_token') ?? '');
      if (refresh === undefined || refresh.used || refresh.session.ended) return json(response, 400, { error: 'invalid_grant' });
      refresh.used = true;
      return json(response, 200, tokens(refresh.session));
    }
    return json(response, 400, { error: 'unsupported_grant_type' });
  }

  function logout(form: URLSearchParams, response: ServerResponse): void {
    const refresh = refreshTokens.get(form.get('refresh_token') ?? '');
    if (form.get('client_id') !== clientId || refresh === undefined || refresh.used) {
      return json(response, 400, { error: 'invalid_grant' });
    }
    refresh.session.ended = true;
    response.writeHead(204).end();
  }

  return state;
}
