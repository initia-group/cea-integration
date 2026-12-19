import { createHash, createPublicKey } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import type { JSONWebKeySet } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestIssuer, logoutTokenFaults } from './test-issuer.js';
import type { TestIssuer } from './test-issuer.js';

// Logout tokens, central sessions and held token responses of the test issuer,
// observed as a relying party sees them.

const redirectUri = 'http://localhost:4999/auth/callback';
const verifier = 'a-code-verifier-that-is-long-enough-for-pkce-0123456789';
const challenge = createHash('sha256').update(verifier).digest('base64url');
const backChannelEvent = 'http://schemas.openid.net/event/backchannel-logout';
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function start(): Promise<TestIssuer> {
  const issuer = await createTestIssuer({ clientId: 'app-sample', clientType: 'confidential', clientSecret: 's3cret', redirectUri });
  cleanup.push(() => issuer.close());
  return issuer;
}

async function verified(issuer: TestIssuer, token: string) {
  const keys = createLocalJWKSet(await (await fetch(`${issuer.issuer}/protocol/openid-connect/certs`)).json() as JSONWebKeySet);
  return (await jwtVerify(token, keys, { issuer: issuer.issuer, audience: 'app-sample' })).payload;
}

async function code(issuer: TestIssuer): Promise<string> {
  const url = new URL(`${issuer.issuer}/protocol/openid-connect/auth`);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: 'app-sample', redirect_uri: redirectUri, scope: 'openid',
    state: 'state-1', nonce: 'nonce-1', code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  const response = await fetch(url, { redirect: 'manual' });
  return new URL(response.headers.get('location')!).searchParams.get('code')!;
}

function token(issuer: TestIssuer, parameters: Record<string, string>): Promise<Response> {
  return fetch(`${issuer.issuer}/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { authorization: `Basic ${Buffer.from('app-sample:s3cret').toString('base64')}` },
    body: new URLSearchParams(parameters),
  });
}

const exchange = async (issuer: TestIssuer): Promise<Response> =>
  token(issuer, { grant_type: 'authorization_code', code: await code(issuer), redirect_uri: redirectUri, code_verifier: verifier });

/** A receiver standing in for the application's back-channel logout endpoint. */
async function receiver(answer: (body: string) => { status: number; delayMs?: number }) {
  const received: { body: string; headers: Record<string, unknown> }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += String(chunk); });
    request.on('end', () => {
      received.push({ body, headers: request.headers });
      const { status, delayMs = 0 } = answer(body);
      setTimeout(() => response.writeHead(status, status === 302 ? { location: '/elsewhere' } : {}).end(), delayMs);
    });
  });
  await new Promise<void>((accept) => server.listen(0, '127.0.0.1', accept));
  cleanup.push(() => new Promise((accept) => { server.closeAllConnections(); server.close(() => accept()); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/backchannel-logout`, received };
}

describe('the test issuer\'s logout tokens', () => {
  it('shapes an invalidation logout token like the CEA extension: sid, sub and exactly one boundary', async () => {
    const issuer = await start();

    const logout = issuer.logoutToken({ sessionId: 'central-1', subject: 'user-1', boundary: { kind: 'availability', version: 3 } });

    expect(decodeProtectedHeader(logout)).toMatchObject({ alg: 'RS256', typ: 'logout+jwt', kid: issuer.signingKey.kid });
    const claims = await verified(issuer, logout);
    expect(Object.keys(claims).sort()).toEqual(
      ['aud', 'cea_availability_version_boundary', 'events', 'exp', 'iat', 'iss', 'jti', 'sid', 'sub', 'typ']);
    expect(claims).toMatchObject({ aud: 'app-sample', sid: 'central-1', sub: 'user-1', typ: 'Logout', cea_availability_version_boundary: 3,
      events: { [backChannelEvent]: {} } });
    expect(claims.exp! - claims.iat!).toBe(120);
  });

  it('omits sid for a central session without one and every boundary for a regular logout', async () => {
    const issuer = await start();

    const subjectOnly = await verified(issuer, issuer.logoutToken({ subject: 'user-1', boundary: { kind: 'account', version: 2 } }));
    const regular = await verified(issuer, issuer.logoutToken({ sessionId: 'central-1', subject: 'user-1' }));

    expect(subjectOnly).not.toHaveProperty('sid');
    expect(subjectOnly).toMatchObject({ sub: 'user-1', cea_account_version_boundary: 2 });
    expect(Object.keys(regular).filter((claim) => claim.endsWith('_version_boundary'))).toEqual([]);
    expect(regular).toMatchObject({ sid: 'central-1', sub: 'user-1' });
  });

  it('issues a fresh jti per token', async () => {
    const issuer = await start();
    const request = { sessionId: 'central-1', subject: 'user-1' };

    expect(decodeJwt(issuer.logoutToken(request)).jti).not.toBe(decodeJwt(issuer.logoutToken(request)).jti);
  });

  it.each(logoutTokenFaults)('makes the %s fault invalid under the contract', async (fault) => {
    const issuer = await start();

    const logout = issuer.logoutToken({ sessionId: 'central-1', subject: 'user-1', boundary: { kind: 'access', version: 2 }, fault });

    const claims = decodeJwt(logout);
    const check = {
      signature: async () => expect(verified(issuer, logout)).rejects.toThrow(),
      issuer: () => expect(claims.iss).not.toBe(issuer.issuer),
      audience: () => expect(claims.aud).not.toBe('app-sample'),
      expired: () => expect(claims.exp! * 1_000).toBeLessThan(Date.now()),
      missingEvent: () => expect(claims).not.toHaveProperty('events'),
      nonce: () => expect(claims).toHaveProperty('nonce'),
      missingSessionAndSubject: () => expect([claims.sid, claims.sub]).toEqual([undefined, undefined]),
      invalidBoundary: () => expect(claims['cea_access_version_boundary']).toBe(0),
      missingTokenId: () => expect(claims).not.toHaveProperty('jti'),
      type: () => expect(decodeProtectedHeader(logout).typ).toBe('JWT'),
      missingIssuedAt: () => expect(claims).not.toHaveProperty('iat'),
      missingExpiry: () => expect(claims).not.toHaveProperty('exp'),
      futureIssuedAt: () => {
        // Far beyond any small clock tolerance, yet still before its exp.
        expect(claims.iat! * 1_000).toBeGreaterThan(Date.now() + 5 * 60_000);
        expect(claims.exp!).toBeGreaterThan(claims.iat!);
      },
      // Forged, yet typed as logout tokens, so that a typ check cannot hide an algorithm defect.
      unsigned: () => expect(decodeProtectedHeader(logout)).toEqual({ alg: 'none', typ: 'logout+jwt' }),
      publicKeyHmac: async () => {
        expect(decodeProtectedHeader(logout)).toEqual({ alg: 'HS256', typ: 'logout+jwt', kid: issuer.signingKey.kid });
        const publicKeyPem = createPublicKey({ key: issuer.signingKey.publicJwk as JsonWebKey, format: 'jwk' })
          .export({ type: 'spki', format: 'pem' });
        await expect(jwtVerify(logout, new TextEncoder().encode(publicKeyPem as string), { algorithms: ['HS256'] }))
          .resolves.toBeDefined();
      },
    }[fault];
    await check();
  });

  it('delivers a token as CEA does: form-encoded POST without cookies, 200 or 204 acknowledging', async () => {
    const issuer = await start();
    const statuses = [200, 204, 400, 302];
    const endpoint = await receiver(() => ({ status: statuses.shift()! }));
    const logout = issuer.logoutToken({ sessionId: 'central-1', subject: 'user-1' });

    const deliveries = [];
    for (let attempt = 0; attempt < 4; attempt++) deliveries.push(await issuer.deliverLogoutToken(endpoint.url, logout));

    expect(deliveries.map((delivery) => [delivery.status, delivery.acknowledged])).toEqual(
      [[200, true], [204, true], [400, false], [302, false]]);
    expect(new URLSearchParams(endpoint.received[0]!.body).get('logout_token')).toBe(logout);
    expect(endpoint.received[0]!.headers['content-type']).toMatch(/^application\/x-www-form-urlencoded/);
    expect(endpoint.received[0]!.headers).not.toHaveProperty('cookie');
  });

  it('counts an answer after the 2-second deadline as a failed delivery', async () => {
    const issuer = await start();
    const endpoint = await receiver(() => ({ status: 200, delayMs: 2_500 }));

    const delivery = await issuer.deliverLogoutToken(endpoint.url, issuer.logoutToken({ subject: 'user-1' }));

    expect(delivery).toMatchObject({ acknowledged: false, status: undefined });
    expect(delivery.failure).toMatch(/2 s/);
  });
});

describe('the test issuer\'s sign-in plans for logout checks', () => {
  it('reuses a planned central session and omits unplanned version claims', async () => {
    const issuer = await start();
    issuer.planAuthorization({ sessionId: 'central-1', subject: 'user-1', versions: { availability: 2, account: 3 } });

    const tokens = await (await exchange(issuer)).json() as Record<string, string>;

    const id = await verified(issuer, tokens['id_token']!);
    expect(id).toMatchObject({ sid: 'central-1', sub: 'user-1', cea_availability_version: 2, cea_account_version: 3 });
    expect(id).not.toHaveProperty('cea_access_version');
    expect(issuer.signIns[0]).toMatchObject({ sessionId: 'central-1', subject: 'user-1' });
  });

  it('holds a token response until the plan releases it', async () => {
    const issuer = await start();
    let release!: () => void;
    const grants: string[] = [];
    issuer.planAuthorization({
      beforeTokenResponse: (grant, record) => {
        grants.push(`${grant}:${record.sessionId === issuer.signIns[0]!.sessionId}`);
        return new Promise<void>((accept) => { release = accept; });
      },
    });

    const answer = exchange(issuer);
    await expect.poll(() => grants).toEqual(['authorization_code:true']);
    const early = await Promise.race([answer.then(() => 'answered'), new Promise((accept) => setTimeout(accept, 200, 'held'))]);
    release();

    expect(early).toBe('held');
    expect((await answer).status).toBe(200);
  });
});
