import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, createLocalJWKSet, createRemoteJWKSet, exportJWK, generateKeyPair } from 'jose';
import type { CryptoKey, JWK, JWTPayload } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenValidator } from './index.js';
import type { TokenValidator } from './index.js';

const issuer = 'https://login.example/realms/cea';
const clientId = 'app-demo';
const now = Date.UTC(2026, 11, 16, 12) ;
const seconds = Math.floor(now / 1_000);
const logoutEvent = { 'http://schemas.openid.net/event/backchannel-logout': {} };

let signingKey: CryptoKey;
let foreignKey: CryptoKey;
let validator: TokenValidator;
let publicJwk: JWK;

const sign = (claims: Record<string, unknown>, options: { key?: CryptoKey; typ?: string; alg?: string } = {}) =>
  new SignJWT(claims as JWTPayload).setProtectedHeader({ alg: options.alg ?? 'RS256', kid: 'key-1', ...(options.typ ? { typ: options.typ } : {}) })
    .sign(options.key ?? signingKey);

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  ({ privateKey: foreignKey } = await generateKeyPair('RS256'));
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'key-1', alg: 'RS256' };
  const keys = createLocalJWKSet({ keys: [publicJwk] });
  validator = createTokenValidator({ issuer, clientId, keys, now: () => now });
});

const accessClaims = (): JWTPayload => ({
  iss: issuer, aud: [clientId, 'account'], azp: clientId, typ: 'Bearer', sub: 'subject-1', iat: seconds, exp: seconds + 300,
  cea_access_version: 1, cea_availability_version: 2, cea_account_version: 3,
});
const idClaims = (): JWTPayload => ({
  iss: issuer, aud: clientId, azp: clientId, typ: 'ID', sub: 'subject-1', sid: 'sid-1', nonce: 'nonce-1', iat: seconds,
  exp: seconds + 300, email: 'user@example.test', preferred_username: 'user', cea_access_version: 4,
});
const logoutClaims = (): JWTPayload => ({
  iss: issuer, aud: clientId, iat: seconds, exp: seconds + 120, jti: 'jti-1', sid: 'sid-1', sub: 'subject-1', events: logoutEvent,
});

describe('access tokens (CEA-TOKEN-01 to -05)', () => {
  it('accepts a valid access token and reports subject, expiry and versions', async () => {
    expect(await validator.validateAccessToken(await sign(accessClaims()))).toEqual({
      status: 'valid', subject: 'subject-1', expiresAt: (seconds + 300) * 1_000,
      versions: { access: 1, availability: 2, account: 3 },
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['another issuer', { iss: 'https://other.example/realms/cea' }],
    ['another audience', { aud: 'app-other' }],
    ['another authorized party', { azp: 'app-other' }],
    ['an ID token', { typ: 'ID' }],
    ['an expiry beyond the clock tolerance', { exp: seconds - 31, iat: seconds - 331 }],
    ['no subject', { sub: undefined }],
  ])('rejects %s', async (_name, claims) => {
    expect(await validator.validateAccessToken(await sign({ ...accessClaims(), ...claims }))).toEqual({ status: 'invalid' });
  });

  it('rejects a foreign signature and an algorithm other than RS256', async () => {
    expect(await validator.validateAccessToken(await sign(accessClaims(), { key: foreignKey }))).toEqual({ status: 'invalid' });
    const hmac = await new SignJWT(accessClaims()).setProtectedHeader({ alg: 'HS256' }).sign(new Uint8Array(32));
    expect(await validator.validateAccessToken(hmac)).toEqual({ status: 'invalid' });
  });

  it('accepts an expiry within the default tolerance of 30 seconds and applies a configured tolerance', async () => {
    const expired = await sign({ ...accessClaims(), exp: seconds - 20, iat: seconds - 320 });
    expect((await validator.validateAccessToken(expired)).status).toBe('valid');
    const strict = createTokenValidator({ issuer, clientId, clockToleranceSeconds: 0, now: () => now,
      keys: createLocalJWKSet({ keys: [publicJwk] }) });
    expect((await strict.validateAccessToken(expired)).status).toBe('invalid');
  });

  it('reports unavailable signing keys as unavailable', async () => {
    const failing = createTokenValidator({ issuer, clientId, now: () => now,
      keys: async () => { throw new TypeError('fetch failed'); } });
    expect(await failing.validateAccessToken(await sign(accessClaims()))).toEqual({ status: 'unavailable' });
  });
});

describe('ID tokens (CEA-TOKEN-06, CEA-SESSION-02)', () => {
  it('returns the identity a session keeps', async () => {
    expect(await validator.validateIdToken(await sign(idClaims()), { nonce: 'nonce-1' })).toEqual({
      status: 'valid', expiresAt: (seconds + 300) * 1_000,
      identity: { subject: 'subject-1', sessionId: 'sid-1', email: 'user@example.test', username: 'user', versions: { access: 4 } },
    });
  });

  it.each<[string, Record<string, unknown>, { nonce?: string; subject?: string }]>([
    ['another nonce', {}, { nonce: 'other' }],
    ['another subject after refresh', {}, { subject: 'subject-2' }],
    ['an additional audience', { aud: [clientId, 'app-other'] }, {}],
    ['another audience', { aud: 'app-other' }, {}],
    ['an access token', { typ: 'Bearer' }, {}],
    ['an expired token', { exp: seconds - 60, iat: seconds - 360 }, {}],
  ])('rejects %s', async (_name, claims, expected) => {
    expect(await validator.validateIdToken(await sign({ ...idClaims(), ...claims }), expected)).toEqual({ status: 'invalid' });
  });
});

describe('logout tokens (CEA-LOGOUT-02)', () => {
  it('returns the target with sid, sub and boundaries of a Keycloak-shaped token', async () => {
    // Keycloak also sets the payload claim typ Logout; only the JOSE header typ is checked.
    const token = await sign({ ...logoutClaims(), typ: 'Logout', cea_access_version_boundary: 5 }, { typ: 'logout+jwt' });
    expect(await validator.validateLogoutToken(token)).toEqual({ status: 'valid', target: {
      tokenId: 'jti-1', retainUntil: (seconds + 120 + 30) * 1_000, sessionId: 'sid-1', subject: 'subject-1', boundaries: { access: 5 },
    } });
  });

  it('accepts a logout token without typ header and rejects other types', async () => {
    expect((await validator.validateLogoutToken(await sign(logoutClaims()))).status).toBe('valid');
    for (const typ of ['JWT', 'at+jwt', 'secevent+jwt']) {
      expect((await validator.validateLogoutToken(await sign(logoutClaims(), { typ }))).status).toBe('invalid');
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ['a missing event', { events: {} }],
    ['neither sid nor sub', { sid: undefined, sub: undefined }],
    ['a nonce', { nonce: 'n' }],
    ['an empty jti', { jti: '' }],
    ['an iat beyond the clock tolerance in the future', { iat: seconds + 31, exp: seconds + 151 }],
    ['a zero boundary', { cea_account_version_boundary: 0 }],
    ['a string boundary', { cea_availability_version_boundary: '3' }],
    ['another audience', { aud: 'app-other' }],
  ])('rejects %s', async (_name, claims) => {
    expect(await validator.validateLogoutToken(await sign({ ...logoutClaims(), ...claims }))).toEqual({ status: 'invalid' });
  });

  it('accepts an iat within the clock tolerance in the future', async () => {
    const token = await sign({ ...logoutClaims(), iat: seconds + 20, exp: seconds + 140 });
    expect((await validator.validateLogoutToken(token)).status).toBe('valid');
  });
});

describe('unavailable signing keys', () => {
  // The issuer's key-set endpoint, answering as each test scripts it.
  let answer: (response: import('node:http').ServerResponse) => void;
  let server: Server;
  let jwksUri: URL;

  beforeAll(async () => {
    server = createServer((_request, response) => answer(response));
    await new Promise<void>((accept) => server.listen(0, '127.0.0.1', accept));
    jwksUri = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`);
  });

  afterAll(async () => {
    await new Promise((accept) => server.close(accept));
  });

  const remoteValidator = () => createTokenValidator({ issuer, clientId, now: () => now,
    keys: createRemoteJWKSet(jwksUri, { timeoutDuration: 1_000 }) });

  it.each<[string, (response: import('node:http').ServerResponse) => void]>([
    ['a 503 answer', (response) => response.writeHead(503).end()],
    ['a redirect', (response) => response.writeHead(302, { location: 'https://elsewhere.example/certs' }).end()],
    ['a non-JSON body', (response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<html>maintenance</html>')],
    ['a malformed key set', (response) => response.writeHead(200, { 'content-type': 'application/json' }).end('{"keys":"none"}')],
    ['a dropped connection', (response) => response.socket?.destroy()],
  ])('reports access, ID and logout tokens as unavailable after %s', async (_name, scripted) => {
    answer = scripted;
    const validate = remoteValidator();
    expect(await validate.validateAccessToken(await sign(accessClaims()))).toEqual({ status: 'unavailable' });
    expect(await validate.validateIdToken(await sign(idClaims()), { nonce: 'nonce-1' })).toEqual({ status: 'unavailable' });
    expect(await validate.validateLogoutToken(await sign(logoutClaims(), { typ: 'logout+jwt' }))).toEqual({ status: 'unavailable' });
  });

  it('still reports a token whose key the reachable key set does not contain as invalid', async () => {
    answer = (response) => response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ keys: [{ ...publicJwk, kid: 'key-2' }] }));
    expect(await remoteValidator().validateAccessToken(await sign(accessClaims()))).toEqual({ status: 'invalid' });
  });
});
