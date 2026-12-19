import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { CryptoKey, JWK } from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ProviderConfigurationError, ProviderUnavailableError, discoverCeaProvider } from './index.js';

// discoverCeaProvider against a local issuer whose discovery document and key
// set each test scripts (CEA-DISC-01, CEA-DISC-02).

const clientId = 'app-demo';
const clientSecret = 'secret';

type Key = { readonly privateKey: CryptoKey; readonly jwk: JWK };

let server: Server;
let issuer: string;
let keyA: Key;
let keyB: Key;
/** The keys the key-set endpoint publishes. */
let published: readonly Key[] = [];
let keySetRequests = 0;
/** Overrides the discovery answer; by default the document names the configured issuer. */
let discovery: ((response: ServerResponse) => void) | undefined;

async function createKey(kid: string): Promise<Key> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' } };
}

const discoveryDocument = (documentIssuer: string) => ({
  issuer: documentIssuer,
  authorization_endpoint: `${issuer}/auth`,
  token_endpoint: `${issuer}/token`,
  end_session_endpoint: `${issuer}/logout`,
  jwks_uri: `${issuer}/certs`,
  response_types_supported: ['code'],
  subject_types_supported: ['public'],
  id_token_signing_alg_values_supported: ['RS256'],
});

beforeAll(async () => {
  [keyA, keyB] = await Promise.all([createKey('key-a'), createKey('key-b')]);
  server = createServer((request, response) => {
    const { pathname } = new URL(request.url!, issuer);
    if (pathname.endsWith('/.well-known/openid-configuration')) {
      if (discovery !== undefined) { discovery(response); return; }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(discoveryDocument(issuer)));
      return;
    }
    if (pathname.endsWith('/certs')) {
      keySetRequests += 1;
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ keys: published.map((key) => key.jwk) }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((accept) => server.listen(0, '127.0.0.1', accept));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/test`;
});

afterAll(async () => {
  await new Promise((accept) => server.close(accept));
});

afterEach(() => {
  vi.useRealTimers();
  discovery = undefined;
  published = [];
  keySetRequests = 0;
});

const accessToken = (key: Key) => {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({ iss: issuer, aud: clientId, azp: clientId, typ: 'Bearer', sub: 'subject-1', iat: now, exp: now + 300 })
    .setProtectedHeader({ alg: 'RS256', kid: key.jwk.kid! }).sign(key.privateKey);
};

describe('signing-key rotation (CEA-DISC-02)', () => {
  it('reloads the key set for an unknown key ID after a cooldown of at most 5 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    published = [keyA];
    const provider = await discoverCeaProvider({ issuer, clientId, clientSecret });
    expect((await provider.checkAccessToken(await accessToken(keyA))).status).toBe('valid');

    published = [keyA, keyB];
    vi.advanceTimersByTime(5_001);
    expect((await provider.checkAccessToken(await accessToken(keyB))).status).toBe('valid');
    expect(keySetRequests).toBe(2);
  });
});

describe('discovery failures (CEA-DISC-01)', () => {
  it('reports a discovery document that names another issuer as a configuration error', async () => {
    discovery = (response) => response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(discoveryDocument(`${issuer}/`)));
    const failure = await discoverCeaProvider({ issuer, clientId, clientSecret }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderConfigurationError);
    expect((failure as Error).message).toContain(issuer);
  });

  it.each(['http://login.example/realms/cea', 'ftp://127.0.0.1/realms/cea', 'not a URL'])(
    'reports the issuer %s, neither https nor http on a loopback host, as a configuration error', async (configured) => {
      const failure = await discoverCeaProvider({ issuer: configured, clientId, clientSecret }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ProviderConfigurationError);
      expect((failure as Error).message).toContain(configured);
    });

  it('reports a non-2xx discovery answer as unavailable', async () => {
    discovery = (response) => response.writeHead(503).end();
    await expect(discoverCeaProvider({ issuer, clientId, clientSecret })).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('reports an unreachable issuer as unavailable', async () => {
    const closed = createServer();
    await new Promise<void>((accept) => closed.listen(0, '127.0.0.1', accept));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((accept) => closed.close(accept));
    await expect(discoverCeaProvider({ issuer: `http://127.0.0.1:${port}/realms/test`, clientId, clientSecret }))
      .rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});
