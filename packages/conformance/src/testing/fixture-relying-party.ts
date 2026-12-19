/**
 * A small relying party for the conformance test's own tests,
 * following the reference application (apps/example) in what the checks
 * observe. CEA_FIXTURE_DEFECT selects one deliberate defect, so that each
 * check is proven to fail against exactly the behavior it targets. Without
 * CEA_CLIENT_SECRET it is a public client without back-channel logout. With
 * CEA_FIXTURE_RESPONSE_MODE=form_post it requests the response mode
 * `form_post` and accepts the authorization response only as a POST, as it
 * does with the defect form-post-lax-binding-cookie. Two correct variants
 * vary the timing (#312): CEA_FIXTURE_SIGN_IN_DELAY_MS delays the start of
 * every sign-in, as a cold start or a slow session store does, and
 * CEA_FIXTURE_REFRESH_AHEAD_SECONDS refreshes that many seconds before the
 * access token expires. Test-only: never published, never a template.
 *
 * Run: node --import tsx fixture-relying-party.ts, with CEA_ISSUER,
 * CEA_CLIENT_ID, PORT and optionally CEA_CLIENT_SECRET, CEA_FIXTURE_DEFECT,
 * CEA_FIXTURE_RESPONSE_MODE, CEA_FIXTURE_SIGN_IN_DELAY_MS and
 * CEA_FIXTURE_REFRESH_AHEAD_SECONDS.
 */
import { createHash, createHmac, createPublicKey, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyOptions } from 'jose';
import { fixtureDefects, fixtureSignInLifetimeSeconds } from './fixture-defects.js';
import type { FixtureDefect } from './fixture-defects.js';


const versionKinds = ['access', 'availability', 'account'] as const;
type Versions = Partial<Record<(typeof versionKinds)[number], number>>;

interface Session {
  readonly subject: string;
  readonly sessionId: string | undefined;
  /** CEA version claims of the latest ID token. */
  readonly versions: Versions;
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly refreshToken: string | undefined;
}

/** A validated logout token, kept until its exp (replay ledger and race guard). */
interface LogoutTarget {
  readonly sessionId: string | undefined;
  readonly subject: string | undefined;
  readonly boundaries: Versions;
  readonly expiresAt: number;
}

interface TokenResponse {
  readonly access_token?: string;
  readonly id_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
}

async function main(): Promise<void> {
  const env = (name: string): string => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const issuer = env('CEA_ISSUER');
  const clientId = env('CEA_CLIENT_ID');
  const clientSecret = process.env['CEA_CLIENT_SECRET'] || undefined;
  const port = Number(env('PORT'));
  const defect = process.env['CEA_FIXTURE_DEFECT'] as FixtureDefect | undefined;
  if (defect !== undefined && !Object.hasOwn(fixtureDefects, defect)) throw new Error(`Unknown defect ${defect}`);
  const laxBindingCookie = defect === 'form-post-lax-binding-cookie';
  const formPost = process.env['CEA_FIXTURE_RESPONSE_MODE'] === 'form_post' || laxBindingCookie;
  const noOpenId = defect === 'no-openid' || defect === 'no-openid-untyped-access-token';
  const withoutPkce = defect === 'public-client-without-pkce';
  const signInDelayMs = Number(process.env['CEA_FIXTURE_SIGN_IN_DELAY_MS'] ?? 0);
  const refreshAheadMs = Number(process.env['CEA_FIXTURE_REFRESH_AHEAD_SECONDS'] ?? 0) * 1_000;
  const origin = `http://localhost:${port}`;
  const redirectUri = `${origin}/auth/callback`;

  const metadata = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json() as Record<string, string>;
  if (metadata['issuer'] !== issuer) throw new Error('Issuer mismatch');
  const keys = createRemoteJWKSet(new URL(metadata['jwks_uri']!));

  const logins = new Map<string, { state: string; nonce: string; verifier: string; expiresAt: number }>();
  const sessions = new Map<string, Session>();
  const logouts = new Map<string, LogoutTarget>();

  const applies = (target: LogoutTarget, session: Session): boolean => {
    const addressed = defect === 'sid-only' || (target.sessionId !== undefined && defect !== 'sid-ignored')
      ? target.sessionId !== undefined && session.sessionId === target.sessionId
      : session.subject === target.subject;
    if (defect === 'boundaryless-logout-ignored' && Object.keys(target.boundaries).length === 0) return false;
    if (!addressed || defect === 'ignored-boundary') return addressed;
    return Object.entries(target.boundaries).every(([kind, boundary]) => {
      const version = session.versions[kind as keyof Versions];
      return version === undefined ? defect !== 'missing-version-kept' : version < boundary;
    });
  };
  const forgetExpiredLogouts = (): void => {
    for (const [id, target] of logouts) if (target.expiresAt <= Date.now()) logouts.delete(id);
  };
  /** Stores a session unless a kept logout token addresses it; a sign-in or refresh finishing late cannot resurrect it. */
  const store = (id: string, session: Session): boolean => {
    forgetExpiredLogouts();
    if (defect !== 'resurrection-race' && [...logouts.values()].some((target) => applies(target, session))) {
      sessions.delete(id);
      return false;
    }
    sessions.set(id, session);
    return true;
  };

  /** Verifies a logout token's signature and its registered claims, unless a defect skips one of them. */
  async function verifiedLogoutToken(token: string): Promise<{ claims: JWTPayload; type: string | undefined }> {
    const options: JWTVerifyOptions = {
      ...(defect === 'unchecked-logout-token-issuer' ? {} : { issuer }),
      ...(defect === 'unchecked-logout-token-audience' ? {} : { audience: clientId }),
      clockTolerance: defect === 'expired-logout-token-accepted' ? '1 day' : 30,
    };
    const header = decodeProtectedHeader(token);
    const forged = (defect === 'unsigned-logout-token-accepted' && header.alg === 'none') ||
      (defect === 'public-key-hmac-logout-token-accepted' && header.alg === 'HS256' && await publicKeyHmacValid(token, header.kid));
    if (defect === 'unverified-logout-token' || forged) {
      const claims = decodeJwt(token);
      const audiences = typeof claims.aud === 'string' ? [claims.aud] : claims.aud ?? [];
      if (claims.iss !== issuer || !audiences.includes(clientId) || (claims.exp ?? 0) * 1_000 < Date.now()) throw new Error('invalid');
      return { claims, type: header.typ };
    }
    const verified = await jwtVerify(token, keys, { ...options, algorithms: ['RS256'], requiredClaims: [
      ...(defect === 'logout-token-without-iat-accepted' ? [] : ['iat']),
      ...(defect === 'logout-token-without-exp-accepted' ? [] : ['exp']),
      ...(defect === 'logout-token-without-jti-accepted' ? [] : ['jti']),
    ] });
    return { claims: verified.payload, type: verified.protectedHeader.typ };
  }

  async function validateLogoutToken(token: string): Promise<[string, LogoutTarget] | null> {
    try {
      const { claims, type } = await verifiedLogoutToken(token);
      const { iat, sid, sub, events } = claims;
      if (defect !== 'future-logout-token-accepted' && iat !== undefined && iat * 1_000 > Date.now() + 30_000) return null;
      if (defect !== 'unchecked-logout-token-type' && type !== undefined && type !== 'logout+jwt') return null;
      const jti = defect === 'logout-token-without-jti-accepted' && claims.jti === undefined ? randomBytes(16).toString('hex') : claims.jti;
      const event = (events as Record<string, unknown> | undefined)?.['http://schemas.openid.net/event/backchannel-logout'];
      if ((defect !== 'logout-token-without-sid-and-sub-accepted' && typeof sid !== 'string' && typeof sub !== 'string') ||
          typeof jti !== 'string' || jti === '' ||
          (defect !== 'logout-token-with-nonce-accepted' && Object.hasOwn(claims, 'nonce')) ||
          (defect !== 'logout-token-without-event-accepted' && (typeof event !== 'object' || event === null))) return null;
      const boundaries: Versions = {};
      for (const kind of versionKinds) {
        const boundary = claims[`cea_${kind}_version_boundary`];
        if (boundary === undefined) continue;
        if (typeof boundary !== 'number' || !Number.isSafeInteger(boundary) ||
          (boundary < 1 && defect !== 'invalid-logout-boundary-accepted')) return null;
        boundaries[kind] = boundary;
      }
      return [jti, { sessionId: sid as string | undefined, subject: sub, boundaries, expiresAt: (claims.exp ?? Number.POSITIVE_INFINITY) * 1_000 }];
    } catch {
      return null;
    }
  }

  /** Checks claims of a token whose signature a defect skipped or verified the wrong way. */
  const checkedClaims = (claims: JWTPayload, options: JWTVerifyOptions): JWTPayload => {
    const audiences = typeof claims.aud === 'string' ? [claims.aud] : claims.aud ?? [];
    if ((options.issuer !== undefined && claims.iss !== options.issuer) ||
        (options.audience !== undefined && !audiences.includes(options.audience as string)) ||
        (claims.exp ?? 0) * 1_000 < Date.now()) throw new Error('invalid');
    return claims;
  };

  /** HS256 verified with the issuer's public key (PEM) as secret: the algorithm-confusion defect. */
  async function publicKeyHmacValid(token: string, kid: string | undefined): Promise<boolean> {
    const { keys: jwks } = await (await fetch(metadata['jwks_uri']!)).json() as { keys: JsonWebKey[] };
    const jwk = jwks.find((candidate) => (candidate as { kid?: string }).kid === kid);
    if (jwk === undefined) return false;
    const secret = createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
    const input = token.slice(0, token.lastIndexOf('.'));
    return createHmac('sha256', secret).update(input).digest('base64url') === token.slice(token.lastIndexOf('.') + 1);
  }

  async function verify(token: string, options: JWTVerifyOptions, kind: 'access' | 'id'): Promise<JWTPayload> {
    const unverified = kind === 'access' ? defect === 'unverified-signature' : defect === 'unverified-id-token-signature';
    if (unverified) return checkedClaims(decodeJwt(token), options);
    const header = decodeProtectedHeader(token);
    const acceptsUnsigned = kind === 'access' ? defect === 'unsigned-token-accepted' : defect === 'unsigned-id-token-accepted';
    const acceptsPublicKeyHmac = kind === 'access'
      ? defect === 'public-key-hmac-accepted' : defect === 'public-key-hmac-id-token-accepted';
    if (acceptsUnsigned && header.alg === 'none') return checkedClaims(decodeJwt(token), options);
    if (acceptsPublicKeyHmac && header.alg === 'HS256') {
      if (!await publicKeyHmacValid(token, header.kid)) throw new Error('invalid');
      return checkedClaims(decodeJwt(token), options);
    }
    return (await jwtVerify(token, keys, { algorithms: ['RS256'], clockTolerance: 30, ...options })).payload;
  }

  /** An access token as bearer credential: RS256, issuer, audience, azp and typ Bearer. */
  async function bearerSubject(token: string): Promise<string | undefined> {
    try {
      const access = await verify(token, { issuer, audience: clientId }, 'access');
      if ((defect !== 'id-token-as-bearer' && access['typ'] !== 'Bearer') || access['azp'] !== clientId) return undefined;
      return access.sub;
    } catch {
      return undefined;
    }
  }

  async function accept(response: TokenResponse, nonce?: string): Promise<Session | null> {
    const { access_token: accessToken, id_token: idToken } = response;
    // The no-openid defects sign in without an ID token and take the identity from the access token.
    if (accessToken === undefined || (idToken === undefined && !noOpenId)) return null;
    try {
      const idClaims = idToken === undefined ? undefined : await verify(idToken, {
        ...(defect === 'unchecked-id-token-issuer' ? {} : { issuer }),
        ...(defect === 'unchecked-id-token-audience' ? {} : { audience: clientId }),
      }, 'id');
      if (idClaims !== undefined && nonce !== undefined && defect !== 'unchecked-nonce' && idClaims['nonce'] !== nonce) return null;
      const access = await verify(accessToken, {
        ...(defect === 'unchecked-issuer' ? {} : { issuer }),
        ...(defect === 'unchecked-audience' ? {} : { audience: clientId }),
        ...(defect === 'expiry-from-expires-in' ? { clockTolerance: '1 day' } : {}),
      }, 'access');
      const id = idClaims ?? access;
      const untyped = defect === 'untyped-access-token' || defect === 'no-openid-untyped-access-token';
      if ((!untyped && access['typ'] !== 'Bearer') || access.sub !== id.sub ||
          (defect !== 'unchecked-authorized-party' && access['azp'] !== clientId)) return null;
      const expiresAt = defect === 'expiry-from-expires-in'
        ? Date.now() + (response.expires_in ?? 0) * 1_000 : access.exp! * 1_000;
      const versions: Versions = {};
      for (const kind of versionKinds) {
        const version = id[`cea_${kind}_version`];
        if (typeof version === 'number') versions[kind] = version;
      }
      return { subject: access.sub!, sessionId: typeof id['sid'] === 'string' ? id['sid'] : undefined, versions,
        accessToken, expiresAt, refreshToken: response.refresh_token };
    } catch {
      return null;
    }
  }

  async function tokenRequest(parameters: Record<string, string>): Promise<TokenResponse | null> {
    const response = await fetch(metadata['token_endpoint']!, {
      method: 'POST',
      headers: {
        ...(clientSecret === undefined ? {} : {
          authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`,
        }),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ ...parameters, ...(clientSecret === undefined ? { client_id: clientId } : {}) }),
    });
    return response.ok ? await response.json() as TokenResponse : null;
  }

  /** One refresh per local session at a time; concurrent requests share its result. */
  const refreshes = new Map<string, Promise<Session | undefined>>();

  async function refresh(id: string, session: Session): Promise<Session | undefined> {
    const tokens = session.refreshToken === undefined ? null
      : await tokenRequest({ grant_type: 'refresh_token', refresh_token: session.refreshToken }).catch(() => null);
    const refreshed = tokens === null ? null : await accept(tokens);
    // A logout during the refresh ended the session; the refresh must not bring it back.
    const ended = defect !== 'resurrection-race' && sessions.get(id) !== session;
    if (ended || refreshed === null || refreshed.subject !== session.subject) {
      if (ended || defect !== 'session-kept-after-failed-refresh') sessions.delete(id);
      return undefined;
    }
    const kept = defect === 'reused-refresh-token' ? { ...refreshed, refreshToken: session.refreshToken } : refreshed;
    return store(id, kept) ? kept : undefined;
  }

  const cookie = (header: string | undefined, name: string): string | undefined =>
    header?.split(';').map((pair) => pair.trim()).find((pair) => pair.startsWith(`${name}=`))?.slice(name.length + 1);
  const redirect = (response: ServerResponse, location: string, cookies: string[] = []): void => {
    response.writeHead(303, { location, 'set-cookie': cookies }).end();
  };
  const newSession = (session: Session): string => {
    const id = randomBytes(24).toString('base64url');
    store(id, session);
    return `session=${id}; Path=/; HttpOnly; SameSite=Lax`;
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', origin);
    const handle = async (): Promise<void> => {
      if (url.pathname === '/auth/callback' && process.env['CEA_FIXTURE_CRASH_ON_CALLBACK'] === 'true') {
        // Simulates an application that crashes during the run (#304).
        process.stderr.write('fatal: the session store is unreachable\n', () => process.exit(7));
        return;
      }
      if (request.method === 'GET' && url.pathname === '/ready') {
        response.writeHead(204).end();
      } else if (request.method === 'GET' && url.pathname === '/auth/login') {
        if (signInDelayMs > 0) await delay(signInDelayMs);
        const id = randomBytes(24).toString('base64url');
        const login = { state: randomBytes(16).toString('base64url'), nonce: randomBytes(16).toString('base64url'),
          verifier: randomBytes(32).toString('base64url'), expiresAt: Date.now() + fixtureSignInLifetimeSeconds * 1_000 };
        logins.set(id, login);
        const authorization = new URL(metadata['authorization_endpoint']!);
        authorization.search = new URLSearchParams({
          response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
          scope: noOpenId ? 'email profile' : 'openid email profile',
          state: login.state, nonce: login.nonce,
          ...(withoutPkce ? {} : { code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(login.verifier).digest('base64url') }),
          ...(formPost ? { response_mode: 'form_post' } : {}),
        }).toString();
        // Browsers send a cookie with the issuer's cross-site form post only when it is SameSite=None; Secure.
        redirect(response, authorization.href,
          [`login=${id}; Path=/; HttpOnly; ${formPost && !laxBindingCookie ? 'SameSite=None; Secure' : 'SameSite=Lax'}`]);
      } else if (request.method === (formPost ? 'POST' : 'GET') && url.pathname === '/auth/callback') {
        if (formPost) {
          let body = '';
          for await (const chunk of request) body += String(chunk);
          url.search = body;
        }
        const state = url.searchParams.get('state');
        // The defect sign-in-keyed-by-state finds the pending sign-in by its state, in any browser.
        const loginId = defect === 'sign-in-keyed-by-state'
          ? [...logins].find(([, pending]) => pending.state === state)?.[0] ?? ''
          : cookie(request.headers.cookie, 'login') ?? '';
        const login = logins.get(loginId);
        if (defect !== 'reused-state-accepted') logins.delete(loginId);
        const stateAccepted = state === null ? defect === 'missing-state-accepted'
          : state === login?.state || defect === 'unknown-state-accepted';
        if (login === undefined || !stateAccepted || (defect !== 'expired-state-accepted' && login.expiresAt <= Date.now())) {
          return redirect(response, '/?signIn=failed');
        }
        if (url.searchParams.has('error')) {
          if (defect === 'session-on-access-denied') {
            return redirect(response, '/', [newSession({ subject: 'unknown', sessionId: undefined, versions: {},
              accessToken: '', refreshToken: undefined, expiresAt: Date.now() + 300_000 })]);
          }
          return redirect(response, '/?signIn=denied');
        }
        const exchange = { grant_type: 'authorization_code', code: url.searchParams.get('code') ?? '',
          redirect_uri: redirectUri, ...(withoutPkce ? {} : { code_verifier: login.verifier }) };
        let tokens = await tokenRequest(exchange);
        if (tokens === null && defect === 'retried-code-exchange') tokens = await tokenRequest(exchange);
        if (tokens === null && defect === 'session-on-failed-code-exchange') {
          return redirect(response, '/', [newSession({ subject: 'unknown', sessionId: undefined, versions: {},
            accessToken: '', refreshToken: undefined, expiresAt: Date.now() + 300_000 })]);
        }
        const session = tokens === null ? null : await accept(tokens, login.nonce);
        if (session === null) return redirect(response, '/?signIn=failed');
        redirect(response, '/', [newSession(session)]);
      } else if (request.method === 'GET' && url.pathname === '/api/me' && request.headers.authorization?.startsWith('Bearer ')) {
        const subject = await bearerSubject(request.headers.authorization.slice('Bearer '.length));
        if (subject === undefined) response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"invalidToken"}');
        else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ subject }));
      } else if (request.method === 'GET' && url.pathname === '/api/me') {
        const id = cookie(request.headers.cookie, 'session') ?? '';
        let session = sessions.get(id);
        if (session !== undefined && defect !== 'session-beyond-expiry' && session.expiresAt - refreshAheadMs <= Date.now()) {
          let pending = defect === 'unserialized-refresh' ? undefined : refreshes.get(id);
          if (pending === undefined) {
            pending = refresh(id, session);
            refreshes.set(id, pending);
            void pending.finally(() => { if (refreshes.get(id) === pending) refreshes.delete(id); });
          }
          session = await pending;
        }
        if (session === undefined) response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"sessionRequired"}');
        else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ subject: session.subject }));
      } else if (request.method === 'POST' && url.pathname === '/auth/backchannel-logout' && clientSecret !== undefined) {
        let body = '';
        for await (const chunk of request) body += String(chunk);
        // The defect protects the endpoint like a browser form; CEA's delivery carries no cookie or CSRF token.
        if (defect === 'logout-endpoint-requires-csrf-token' && new URLSearchParams(body).get('csrf_token') === null) {
          return void response.writeHead(400).end();
        }
        const validated = await validateLogoutToken(new URLSearchParams(body).get('logout_token') ?? '');
        if (validated === null) return void response.writeHead(400).end();
        const [jti, target] = validated;
        forgetExpiredLogouts();
        if (logouts.has(jti)) return void response.writeHead(defect === 'no-replay-idempotence' ? 400 : 200).end();
        logouts.set(jti, target);
        const apply = (): void => {
          for (const [id, session] of sessions) if (applies(target, session)) sessions.delete(id);
        };
        // The defect acknowledges first and ends the sessions a moment later, as a queued worker would.
        if (defect === 'acknowledged-before-applied') {
          response.writeHead(200).end();
          setTimeout(apply, 300);
          return;
        }
        apply();
        response.writeHead(200).end();
      } else if (request.method === 'POST' && url.pathname === '/auth/logout') {
        sessions.delete(cookie(request.headers.cookie, 'session') ?? '');
        redirect(response, '/', ['session=; Path=/; Max-Age=0']);
      } else {
        response.writeHead(404).end();
      }
    };
    handle().catch(() => { if (!response.headersSent) response.writeHead(500).end(); });
  });
  server.listen(port, '127.0.0.1');
  const stop = (): void => { server.close(() => process.exit(0)); server.closeAllConnections(); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch((failure: unknown) => {
  console.error(failure instanceof Error ? failure.message : failure);
  process.exitCode = 1;
});
