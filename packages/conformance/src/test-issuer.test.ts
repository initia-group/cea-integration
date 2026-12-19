import { X509Certificate, createHash, createPublicKey } from 'node:crypto';
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from 'jose';
import type { JSONWebKeySet, JWK } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { formPostResponse } from './form-post.js';
import { createTestIssuer } from './test-issuer.js';
import type { TestIssuer, TestIssuerOptions } from './test-issuer.js';

// The test issuer through its HTTP endpoints, as a relying party sees it.

const redirectUri = 'http://localhost:4999/auth/callback';
const confidential: TestIssuerOptions = { clientId: 'app-sample', clientType: 'confidential', clientSecret: 's3cret', redirectUri };
const issuers: TestIssuer[] = [];
const verifier = 'a-code-verifier-that-is-long-enough-for-pkce-0123456789';
const challenge = createHash('sha256').update(verifier).digest('base64url');

afterEach(async () => {
  await Promise.all(issuers.splice(0).map((issuer) => issuer.close()));
});

async function start(options = confidential): Promise<TestIssuer> {
  const issuer = await createTestIssuer(options);
  issuers.push(issuer);
  return issuer;
}

async function discover(issuer: TestIssuer): Promise<Record<string, string>> {
  return (await fetch(`${issuer.issuer}/.well-known/openid-configuration`)).json() as Promise<Record<string, string>>;
}

async function authorize(issuer: TestIssuer, extra: Record<string, string> = {}): Promise<URL> {
  const url = new URL((await discover(issuer))['authorization_endpoint']!);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: 'app-sample', redirect_uri: redirectUri, scope: 'openid email profile',
    state: 'state-1', nonce: 'nonce-1', code_challenge: challenge, code_challenge_method: 'S256', ...extra,
  }).toString();
  const response = await fetch(url, { redirect: 'manual' });
  expect(response.status).toBe(302);
  return new URL(response.headers.get('location')!);
}

async function token(issuer: TestIssuer, parameters: Record<string, string>, secret = 's3cret'): Promise<Response> {
  return fetch((await discover(issuer))['token_endpoint']!, {
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from(`app-sample:${secret}`).toString('base64')}` },
    body: new URLSearchParams(parameters),
  });
}

async function signIn(issuer: TestIssuer): Promise<Record<string, string>> {
  const callback = await authorize(issuer);
  const response = await token(issuer, {
    grant_type: 'authorization_code', code: callback.searchParams.get('code')!, redirect_uri: redirectUri, code_verifier: verifier,
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<Record<string, string>>;
}

describe('the test issuer', () => {
  it('publishes a Keycloak-like discovery document and a key set generated for this run', async () => {
    const first = await start();
    const second = await start();

    const metadata = await discover(first);
    expect(metadata).toMatchObject({
      issuer: first.issuer,
      authorization_endpoint: `${first.issuer}/protocol/openid-connect/auth`,
      token_endpoint: `${first.issuer}/protocol/openid-connect/token`,
      jwks_uri: `${first.issuer}/protocol/openid-connect/certs`,
      end_session_endpoint: `${first.issuer}/protocol/openid-connect/logout`,
    });
    const keys = async (issuer: TestIssuer) => (await (await fetch(`${issuer.issuer}/protocol/openid-connect/certs`)).json()) as JSONWebKeySet;
    const firstKey = (await keys(first)).keys.find((key) => key.use === 'sig');
    const secondKey = (await keys(second)).keys.find((key) => key.use === 'sig');
    expect(firstKey).toMatchObject({ kty: 'RSA', alg: 'RS256', use: 'sig' });
    expect(firstKey).not.toHaveProperty('d');
    expect(firstKey!['n']).not.toBe(secondKey!['n']);
  });

  it('publishes an encryption key before its signing key, each with a self-signed certificate, as Keycloak does', async () => {
    const issuer = await start();

    const { keys } = await (await fetch(`${issuer.issuer}/protocol/openid-connect/certs`)).json() as JSONWebKeySet;
    expect(keys.map(({ use, alg, kty }) => ({ use, alg, kty }))).toEqual([
      { use: 'enc', alg: 'RSA-OAEP', kty: 'RSA' },
      { use: 'sig', alg: 'RS256', kty: 'RSA' },
    ]);
    const [encryption, signing] = keys as [JWK, JWK];
    expect(signing.kid).toBe(issuer.signingKey.kid);
    expect(encryption.kid).not.toBe(signing.kid);
    expect(encryption.n).not.toBe(signing.n);
    for (const key of keys) {
      expect(key).not.toHaveProperty('d');
      const der = Buffer.from(key.x5c![0]!, 'base64');
      const certificate = new X509Certificate(der);
      expect(certificate.verify(certificate.publicKey)).toBe(true);
      expect(certificate.publicKey.export({ format: 'jwk' })).toEqual({ kty: 'RSA', n: key.n, e: key.e });
      expect(key.x5t).toBe(createHash('sha1').update(der).digest('base64url'));
      expect(key['x5t#S256']).toBe(createHash('sha256').update(der).digest('base64url'));
    }
  });

  it('signs ID and access tokens with its signing key, never with the encryption key listed first', async () => {
    const issuer = await start();

    const tokens = await signIn(issuer);
    const { keys } = await (await fetch(`${issuer.issuer}/protocol/openid-connect/certs`)).json() as JSONWebKeySet;
    const signing = keys.find((key) => key.use === 'sig')!;
    for (const token of [tokens['id_token']!, tokens['access_token']!]) {
      expect(decodeProtectedHeader(token).kid).toBe(signing.kid);
      await expect(jwtVerify(token, await importJWK(signing, 'RS256'))).resolves.toBeDefined();
      await expect(jwtVerify(token, await importJWK({ ...keys[0]!, alg: 'RS256' }, 'RS256'))).rejects.toThrow();
    }
  });

  it('signs in without the scope openid as Keycloak does: a code, then tokens and refreshes without an ID token', async () => {
    const issuer = await start();

    const callback = await authorize(issuer, { scope: 'profile' });
    const exchange = await token(issuer, {
      grant_type: 'authorization_code', code: callback.searchParams.get('code')!, redirect_uri: redirectUri, code_verifier: verifier,
    });
    const tokens = await exchange.json() as Record<string, string>;
    const refreshed = await (await token(issuer, { grant_type: 'refresh_token', refresh_token: tokens['refresh_token']! })).json() as
      Record<string, string>;

    expect(exchange.status).toBe(200);
    for (const answer of [tokens, refreshed]) {
      expect(answer).not.toHaveProperty('id_token');
      expect(answer).toMatchObject({ scope: 'email profile', token_type: 'Bearer' });
      expect(decodeJwt(answer['access_token']!)['scope']).toBe('email profile');
    }
    expect(issuer.signIns[0]!.idTokens).toEqual([]);
  });

  it.each([['', 'Invalid scopes: '], ['email unknown-scope', 'Invalid scopes: email unknown-scope'],
    ['OpenID email', 'Invalid scopes: OpenID email']])(
    'answers the scope %j without openid with invalid_scope as Keycloak does', async (scope, description) => {
      const issuer = await start();

      const callback = await authorize(issuer, { scope });

      expect(Object.fromEntries(callback.searchParams)).toMatchObject({ error: 'invalid_scope', error_description: description });
    },
  );

  it.each(['openid unknown-scope', 'openid email profile kc-admin-api', 'openid email profile offline_access', 'openid  email',
    'openid Email', 'openid address unknown-scope'])(
    'answers the scope %j next to openid with invalid_scope as Keycloak does', async (scope) => {
      const issuer = await start();

      const callback = await authorize(issuer, { scope });

      expect(Object.fromEntries(callback.searchParams)).toMatchObject({ error: 'invalid_scope', error_description: `Invalid scopes: ${scope}` });
      expect(callback.searchParams.has('code')).toBe(false);
    },
  );

  it('grants the optional client scopes next to openid as Keycloak does in CEA\'s realm', async () => {
    const issuer = await start();

    const callback = await authorize(issuer, { scope: 'openid email profile address phone organization microprofile-jwt' });
    const exchange = await token(issuer, {
      grant_type: 'authorization_code', code: callback.searchParams.get('code')!, redirect_uri: redirectUri, code_verifier: verifier,
    });
    const tokens = await exchange.json() as Record<string, string>;

    expect(exchange.status).toBe(200);
    // Organizations are disabled in CEA's realm: the scope is accepted but not granted.
    expect(tokens['scope']).toBe('openid email profile address phone microprofile-jwt');
    for (const jwt of [tokens['access_token']!, tokens['id_token']!]) {
      expect(decodeJwt(jwt)).toMatchObject({ upn: 'conformance@example.test', groups: expect.arrayContaining(['default-roles-cea']) });
    }
  });

  it('issues RS256 ID and access tokens with the CEA version claims', async () => {
    const issuer = await start();
    issuer.planAuthorization({ versions: { access: 4, availability: 5, account: 6 } });

    const tokens = await signIn(issuer);

    const keys = createLocalJWKSet(await (await fetch(`${issuer.issuer}/protocol/openid-connect/certs`)).json() as JSONWebKeySet);
    const { payload: id } = await jwtVerify(tokens['id_token']!, keys, { issuer: issuer.issuer, audience: 'app-sample' });
    const { payload: access } = await jwtVerify(tokens['access_token']!, keys, { issuer: issuer.issuer, audience: 'app-sample' });
    const versions = { cea_access_version: 4, cea_availability_version: 5, cea_account_version: 6 };
    expect(id).toMatchObject({ typ: 'ID', azp: 'app-sample', nonce: 'nonce-1', ...versions });
    expect(access).toMatchObject({ typ: 'Bearer', azp: 'app-sample', sub: id.sub, sid: id['sid'], ...versions });
    expect(decodeProtectedHeader(tokens['access_token']!)).toMatchObject({ alg: 'RS256', typ: 'JWT' });
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 300 });
  });

  it('answers access_denied when planned and issues no code', async () => {
    const issuer = await start();
    issuer.planAuthorization({ outcome: 'accessDenied' });

    const callback = await authorize(issuer);

    expect(Object.fromEntries(callback.searchParams)).toEqual({ error: 'access_denied', state: 'state-1', iss: issuer.issuer });
  });

  it('accepts each code once, with the right PKCE verifier and client secret only', async () => {
    const issuer = await start();
    const code = (await authorize(issuer)).searchParams.get('code')!;
    const exchange = { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier };

    expect((await token(issuer, exchange, 'wrong')).status).toBe(401);
    expect((await token(issuer, { ...exchange, code_verifier: `${verifier}x` })).status).toBe(400);
    const second = (await authorize(issuer)).searchParams.get('code')!;
    expect((await token(issuer, { ...exchange, code: second })).status).toBe(200);
    expect(await (await token(issuer, { ...exchange, code: second })).json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('counts every exchange of a sign-in\'s code, including a repeated one', async () => {
    const issuer = await start();
    const code = (await authorize(issuer)).searchParams.get('code')!;
    const exchange = { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier };

    expect((await token(issuer, exchange)).status).toBe(200);
    expect(await (await token(issuer, exchange)).json()).toEqual({ error: 'invalid_grant', error_description: 'Code not valid' });
    expect(issuer.signIns[0]!.codeExchanges).toBe(2);
  });

  it('rejects the code exchange when planned, as CEA does when it denies access at the token endpoint', async () => {
    const issuer = await start();
    issuer.planAuthorization({ codeExchange: 'reject' });
    const code = (await authorize(issuer)).searchParams.get('code')!;

    const response = await token(issuer, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_grant', error_description: 'CEA access denied or versions changed' });
    expect(issuer.signIns[0]!.codeExchanges).toBe(1);
  });

  it('issues an ID token with another nonce when planned; the access token stays valid', async () => {
    const issuer = await start();
    issuer.planAuthorization({ idTokenFault: 'nonce' });

    const tokens = await signIn(issuer);

    const keys = createLocalJWKSet(await (await fetch(`${issuer.issuer}/protocol/openid-connect/certs`)).json() as JSONWebKeySet);
    const { payload: id } = await jwtVerify(tokens['id_token']!, keys, { issuer: issuer.issuer, audience: 'app-sample' });
    expect(id['nonce']).toEqual(expect.any(String));
    expect(id['nonce']).not.toBe('nonce-1');
    await expect(jwtVerify(tokens['access_token']!, keys, { issuer: issuer.issuer, audience: 'app-sample' })).resolves.toBeDefined();
  });

  it.each([
    ['signature', { issuer: true, audience: true }],
    ['issuer', { issuer: false, audience: true }],
    ['audience', { issuer: true, audience: false }],
  ] as const)('issues an ID token with a wrong %s when planned; the access token stays valid', async (fault, expected) => {
    const issuer = await start();
    issuer.planAuthorization({ idTokenFault: fault });

    const tokens = await signIn(issuer);

    const keys = createLocalJWKSet(await (await fetch(`${issuer.issuer}/protocol/openid-connect/certs`)).json() as JSONWebKeySet);
    const claims = decodeJwt(tokens['id_token']!);
    expect(claims.iss === issuer.issuer).toBe(expected.issuer);
    expect(claims.aud === 'app-sample').toBe(expected.audience);
    await expect(jwtVerify(tokens['id_token']!, keys, { issuer: issuer.issuer, audience: 'app-sample' })).rejects.toThrow();
    await expect(jwtVerify(tokens['access_token']!, keys, { issuer: issuer.issuer, audience: 'app-sample' })).resolves.toBeDefined();
  });

  it.each([['unsigned', 'none'], ['publicKeyHmac', 'HS256']] as const)(
    'issues a forged ID token (%s) when planned; the access token stays valid', async (fault, algorithm) => {
      const issuer = await start();
      issuer.planAuthorization({ idTokenFault: fault });

      const tokens = await signIn(issuer);

      const keys = createLocalJWKSet(await (await fetch(`${issuer.issuer}/protocol/openid-connect/certs`)).json() as JSONWebKeySet);
      expect(decodeProtectedHeader(tokens['id_token']!).alg).toBe(algorithm);
      expect(decodeJwt(tokens['id_token']!)).toMatchObject({ iss: issuer.issuer, aud: 'app-sample', typ: 'ID', nonce: 'nonce-1' });
      await expect(jwtVerify(tokens['access_token']!, keys, { issuer: issuer.issuer, audience: 'app-sample' })).resolves.toBeDefined();
    },
  );

  it('issues an unsigned access token (alg none) when planned', async () => {
    const issuer = await start();
    issuer.planAuthorization({ accessTokenFault: 'unsigned' });

    const tokens = await signIn(issuer);

    const accessToken = tokens['access_token']!;
    expect(decodeProtectedHeader(accessToken)).toEqual({ alg: 'none', typ: 'JWT' });
    expect(accessToken.endsWith('.')).toBe(true);
    expect(decodeJwt(accessToken)).toMatchObject({ iss: issuer.issuer, azp: 'app-sample', typ: 'Bearer' });
  });

  it('issues an access token signed with HS256 under the issuer\'s public key as secret when planned', async () => {
    const issuer = await start();
    issuer.planAuthorization({ accessTokenFault: 'publicKeyHmac' });

    const tokens = await signIn(issuer);

    const accessToken = tokens['access_token']!;
    expect(decodeProtectedHeader(accessToken)).toMatchObject({ alg: 'HS256', kid: issuer.signingKey.kid });
    const publicKeyPem = createPublicKey({ key: issuer.signingKey.publicJwk as JsonWebKey, format: 'jwk' })
      .export({ type: 'spki', format: 'pem' });
    await expect(jwtVerify(accessToken, new TextEncoder().encode(publicKeyPem as string), { algorithms: ['HS256'] }))
      .resolves.toMatchObject({ payload: { iss: issuer.issuer, typ: 'Bearer' } });
  });

  it('issues an ID token of the client as access token when planned, recording the issued ID tokens', async () => {
    const issuer = await start();
    issuer.planAuthorization({ accessTokenFault: 'idToken' });

    const tokens = await signIn(issuer);

    const keys = createLocalJWKSet(await (await fetch(`${issuer.issuer}/protocol/openid-connect/certs`)).json() as JSONWebKeySet);
    const { payload: access } = await jwtVerify(tokens['access_token']!, keys, { issuer: issuer.issuer, audience: 'app-sample' });
    expect(access).toMatchObject({ typ: 'ID', aud: 'app-sample', azp: 'app-sample' });
    expect(decodeJwt(tokens['id_token']!)['at_hash'])
      .toBe(createHash('sha256').update(tokens['access_token']!).digest().subarray(0, 16).toString('base64url'));
    expect(issuer.signIns[0]!.idTokens).toEqual([tokens['id_token']]);
  });

  it('rotates refresh tokens and rejects a used one', async () => {
    const issuer = await start();
    const { refresh_token: first } = await signIn(issuer);

    const rotated = await token(issuer, { grant_type: 'refresh_token', refresh_token: first! });
    const reused = await token(issuer, { grant_type: 'refresh_token', refresh_token: first! });

    expect(rotated.status).toBe(200);
    expect((await rotated.json() as Record<string, string>)['refresh_token']).not.toBe(first);
    expect(reused.status).toBe(400);
    expect(issuer.signIns[0]).toMatchObject({ refreshRequests: 2, reusedRefreshTokens: 1 });
  });

  it('ends the refresh session on reuse, as Keycloak detaches the client session', async () => {
    const issuer = await start();
    const { refresh_token: first } = await signIn(issuer);
    const rotated = await (await token(issuer, { grant_type: 'refresh_token', refresh_token: first! })).json() as Record<string, string>;

    const reused = await token(issuer, { grant_type: 'refresh_token', refresh_token: first! });
    const afterReuse = await token(issuer, { grant_type: 'refresh_token', refresh_token: rotated['refresh_token']! });

    expect(await reused.json()).toEqual({ error: 'invalid_grant', error_description: 'Maximum allowed refresh token reuse exceeded' });
    expect(afterReuse.status).toBe(400);
    expect(await afterReuse.json()).toEqual({ error: 'invalid_grant', error_description: "Session doesn't have required client" });
  });

  it('calls an older reused refresh token stale', async () => {
    const issuer = await start();
    const { refresh_token: first } = await signIn(issuer);
    const { refresh_token: second } = await (await token(issuer, { grant_type: 'refresh_token', refresh_token: first! })).json() as Record<string, string>;
    expect((await token(issuer, { grant_type: 'refresh_token', refresh_token: second! })).status).toBe(200);

    const reused = await token(issuer, { grant_type: 'refresh_token', refresh_token: first! });

    expect(await reused.json()).toEqual({ error: 'invalid_grant', error_description: 'Stale token' });
  });

  it('keeps a refresh token usable when a refresh was refused before Keycloak checked it', async () => {
    const issuer = await start();
    issuer.planAuthorization({ refresh: 'unavailableOnce' });
    const { refresh_token: first } = await signIn(issuer);

    const unavailable = await token(issuer, { grant_type: 'refresh_token', refresh_token: first! });
    const retried = await token(issuer, { grant_type: 'refresh_token', refresh_token: first! });

    expect(unavailable.status).toBe(503);
    expect(retried.status).toBe(200);
    expect(issuer.signIns[0]).toMatchObject({ refreshRequests: 2, reusedRefreshTokens: 0 });
  });

  it('records the exp of every access token it issues to a sign-in, from the code exchange and each refresh (#312)', async () => {
    const issuer = await start();
    const { access_token: first, refresh_token: refreshToken } = await signIn(issuer);
    const { access_token: second } = await (await token(issuer, { grant_type: 'refresh_token', refresh_token: refreshToken! }))
      .json() as Record<string, string>;

    expect(issuer.signIns[0]!.accessTokenExpiries).toEqual([decodeJwt(first!).exp, decodeJwt(second!).exp]);
  });

  it('decides only refreshes after the access token expired by the plan when told to rotate the ones before (#312)', async () => {
    const issuer = await start();
    issuer.planAuthorization({ refresh: 'reject', rotateBeforeExpiry: true, accessTokenLifetimeSeconds: 1 });
    const { refresh_token: first } = await signIn(issuer);

    const beforeExpiry = await token(issuer, { grant_type: 'refresh_token', refresh_token: first! });
    const { refresh_token: second } = await beforeExpiry.clone().json() as Record<string, string>;
    const expiry = issuer.signIns[0]!.accessTokenExpiries.at(-1)!;
    await new Promise((resolve) => setTimeout(resolve, expiry * 1_000 - Date.now() + 50));
    const afterExpiry = await token(issuer, { grant_type: 'refresh_token', refresh_token: second! });

    expect(beforeExpiry.status).toBe(200);
    expect(afterExpiry.status).toBe(400);
    expect(issuer.signIns[0]).toMatchObject({ refreshRequests: 2, refreshesAfterExpiry: 1, reusedRefreshTokens: 0 });
  });

  it('counts refreshes of a sign-in that arrive while another one is unanswered (#312)', async () => {
    const issuer = await start();
    issuer.planAuthorization({ refreshLatencyMs: 300 });
    const { refresh_token: first } = await signIn(issuer);

    const sequential = await token(issuer, { grant_type: 'refresh_token', refresh_token: first! });
    const { refresh_token: second } = await sequential.json() as Record<string, string>;
    expect(issuer.signIns[0]!.overlappingRefreshes).toBe(0);
    await Promise.all([1, 2].map(() => token(issuer, { grant_type: 'refresh_token', refresh_token: second! })));

    expect(issuer.signIns[0]).toMatchObject({ refreshRequests: 3, overlappingRefreshes: 1 });
  });

  it('delays refresh responses by the planned latency', async () => {
    const issuer = await start();
    issuer.planAuthorization({ refreshLatencyMs: 300 });
    const { refresh_token: first } = await signIn(issuer);

    const startedAt = Date.now();
    const response = await token(issuer, { grant_type: 'refresh_token', refresh_token: first! });

    expect(response.status).toBe(200);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(290);
  });

  describe('handles PKCE parameters as CEA\'s Keycloak does (observed 2026-12-17, #288)', () => {
    // Keycloak 26 with the CEA extension: public clients are provisioned with
    // pkce.code.challenge.method S256, confidential clients without a method.
    const plainChallenge = 'p'.repeat(43);
    const missingMethod = 'Missing parameter: code_challenge_method';
    const missingChallenge = 'Missing parameter: code_challenge';
    const notConfigured = 'Invalid parameter: code challenge method is not matching the configured one';
    const invalidMethod = 'Invalid parameter: code_challenge_method';
    const invalidChallenge = 'Invalid parameter: code_challenge';

    /** The redirect of an authorization request with only the given PKCE parameters. */
    async function authorizeWith(issuer: TestIssuer, pkce: Record<string, string>): Promise<Record<string, string>> {
      const url = new URL(`${issuer.issuer}/protocol/openid-connect/auth`);
      url.search = new URLSearchParams({ response_type: 'code', client_id: 'app-sample', redirect_uri: redirectUri,
        scope: 'openid', state: 'state-2', ...pkce }).toString();
      const response = await fetch(url, { redirect: 'manual' });
      return Object.fromEntries(new URL(response.headers.get('location')!).searchParams);
    }
    const client = (clientType: 'public' | 'confidential') =>
      start(clientType === 'public' ? { clientId: 'app-sample', clientType, redirectUri } : confidential);

    it.each([
      ['no PKCE', 'public', {}, missingMethod],
      ['a challenge without method', 'public', { code_challenge: challenge }, missingMethod],
      ['S256 without challenge', 'public', { code_challenge_method: 'S256' }, missingChallenge],
      ['plain without challenge', 'public', { code_challenge_method: 'plain' }, notConfigured],
      ['plain', 'public', { code_challenge: plainChallenge, code_challenge_method: 'plain' }, notConfigured],
      ['an unknown method', 'public', { code_challenge: challenge, code_challenge_method: 's256' }, notConfigured],
      ['a malformed S256 challenge', 'public', { code_challenge: 'abc', code_challenge_method: 'S256' }, invalidChallenge],
      ['S256 without challenge', 'confidential', { code_challenge_method: 'S256' }, missingChallenge],
      ['plain without challenge', 'confidential', { code_challenge_method: 'plain' }, missingChallenge],
      ['an unknown method', 'confidential', { code_challenge: challenge, code_challenge_method: 's256' }, invalidMethod],
      ['an empty method', 'confidential', { code_challenge: challenge, code_challenge_method: '' }, invalidMethod],
      ['a malformed plain challenge', 'confidential', { code_challenge: 'abc', code_challenge_method: 'plain' }, invalidChallenge],
      ['an empty S256 challenge', 'confidential', { code_challenge: '', code_challenge_method: 'S256' }, invalidChallenge],
    ] as const)('refuses %s for a %s client before sign-in', async (_case, clientType, pkce, description) => {
      const issuer = await client(clientType);
      expect(await authorizeWith(issuer, pkce))
        .toEqual({ error: 'invalid_request', error_description: description, state: 'state-2', iss: issuer.issuer });
      expect(issuer.signIns[0]?.authorizationError).toBe('invalid_request');
    });

    it.each([
      ['S256', 'public', { code_challenge: challenge, code_challenge_method: 'S256' }],
      ['no PKCE', 'confidential', {}],
      ['a challenge without method', 'confidential', { code_challenge: challenge }],
      ['plain', 'confidential', { code_challenge: plainChallenge, code_challenge_method: 'plain' }],
      ['S256', 'confidential', { code_challenge: challenge, code_challenge_method: 'S256' }],
    ] as const)('issues a code for %s to a %s client', async (_case, clientType, pkce) => {
      expect(await authorizeWith(await client(clientType), pkce)).toHaveProperty('code');
    });

    /** The token endpoint's answer to a confidential client's code exchange. */
    async function exchange(pkce: Record<string, string>, codeVerifier?: string): Promise<{ status: number; body: unknown }> {
      const issuer = await client('confidential');
      const { code } = await authorizeWith(issuer, pkce);
      const response = await token(issuer, { grant_type: 'authorization_code', code: code!, redirect_uri: redirectUri,
        ...(codeVerifier === undefined ? {} : { code_verifier: codeVerifier }) });
      const body = await response.json() as Record<string, unknown>;
      return { status: response.status, body: response.status === 200 ? 'tokens' : body };
    }
    const accepted = { status: 200, body: 'tokens' };
    const refused = (description: string) => ({ status: 400, body: { error: 'invalid_grant', error_description: description } });

    it('treats a challenge without method as plain for a confidential client', async () => {
      expect(await exchange({ code_challenge: challenge }, challenge)).toEqual(accepted);
      expect(await exchange({ code_challenge: challenge }, verifier)).toEqual(refused('PKCE verification failed: Code mismatch'));
    });

    it('checks plain and S256 verifiers', async () => {
      expect(await exchange({ code_challenge: plainChallenge, code_challenge_method: 'plain' }, plainChallenge)).toEqual(accepted);
      expect(await exchange({ code_challenge: plainChallenge, code_challenge_method: 'plain' }, `${plainChallenge}x`))
        .toEqual(refused('PKCE verification failed: Code mismatch'));
      expect(await exchange({ code_challenge: challenge, code_challenge_method: 'S256' }, verifier)).toEqual(accepted);
    });

    it('refuses a missing or malformed verifier after a challenge', async () => {
      const s256 = { code_challenge: challenge, code_challenge_method: 'S256' };
      expect(await exchange(s256)).toEqual(refused('PKCE code verifier not specified'));
      expect(await exchange(s256, 'abc')).toEqual(refused('PKCE verification failed: Invalid code verifier'));
    });

    it('refuses a verifier when the authorization request carried no challenge', async () => {
      expect(await exchange({}, verifier)).toEqual(refused('PKCE code verifier specified but challenge not present in authorization'));
      expect(await exchange({})).toEqual(accepted);
    });
  });

  describe('answers in the response modes query and form_post (product decision of 2026-12-17, #294)', () => {
    async function authorizationAnswer(issuer: TestIssuer, extra: Record<string, string>): Promise<Response> {
      const url = new URL(`${issuer.issuer}/protocol/openid-connect/auth`);
      url.search = new URLSearchParams({ response_type: 'code', client_id: 'app-sample', redirect_uri: redirectUri, scope: 'openid',
        state: 'state-3', code_challenge: challenge, code_challenge_method: 'S256', ...extra }).toString();
      return fetch(url, { redirect: 'manual' });
    }

    it('posts the authorization response to the redirect URI with a self-submitting form', async () => {
      const issuer = await start();
      const answer = await authorizationAnswer(issuer, { response_mode: 'form_post' });

      expect(answer.status).toBe(200);
      expect(answer.headers.get('content-type')).toMatch(/^text\/html/);
      expect(answer.headers.get('cache-control')).toBe('no-store');
      const html = await answer.text();
      expect(html).toMatch(/onload="document\.forms\[0\]\.submit\(\)"/);
      const form = formPostResponse(html, issuer.issuer)!;
      expect(form.action.href).toBe(redirectUri);
      const parameters = Object.fromEntries(form.parameters);
      expect(parameters).toEqual({ code: expect.any(String), session_state: expect.any(String), state: 'state-3', iss: issuer.issuer });
      const exchanged = await token(issuer, { grant_type: 'authorization_code', code: parameters['code']!, redirect_uri: redirectUri,
        code_verifier: verifier });
      expect(exchanged.status).toBe(200);
    });

    it('posts errors in the response mode form_post as well', async () => {
      const issuer = await start();
      issuer.planAuthorization({ outcome: 'accessDenied' });
      const form = formPostResponse(await (await authorizationAnswer(issuer, { response_mode: 'form_post' })).text(), issuer.issuer)!;
      expect(Object.fromEntries(form.parameters)).toEqual({ error: 'access_denied', state: 'state-3', iss: issuer.issuer });
    });

    it('redirects with the response in the query for the mode query or none', async () => {
      const issuer = await start();
      for (const extra of [{ response_mode: 'query' }, {}]) {
        const answer = await authorizationAnswer(issuer, extra);
        expect(answer.status).toBe(302);
        expect(new URL(answer.headers.get('location')!).searchParams.has('code')).toBe(true);
      }
    });

    it.each(['fragment', 'query.jwt', 'fragment.jwt', 'form_post.jwt', 'jwt', 'FORM_POST', 'unknown'])(
      'refuses the response mode %s with invalid_request in the query, as Keycloak refuses an unknown mode',
      async (mode) => {
        const issuer = await start();
        const answer = await authorizationAnswer(issuer, { response_mode: mode });

        expect(answer.status).toBe(302);
        const location = new URL(answer.headers.get('location')!);
        expect(`${location.origin}${location.pathname}`).toBe(redirectUri);
        expect(Object.fromEntries(location.searchParams)).toEqual({
          error: 'invalid_request', error_description: 'Invalid parameter: response_mode', state: 'state-3', iss: issuer.issuer,
        });
      },
    );

    it('advertises the response modes query and form_post', async () => {
      expect((await discover(await start()))['response_modes_supported']).toEqual(['query', 'form_post']);
    });
  });
});
