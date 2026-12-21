import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { checks } from './checks.js';
import { createTestIssuer } from './test-issuer.js';
import type { TestIssuer } from './test-issuer.js';
import { fixtureConfig } from './testing/fixture-defects.js';

// The expired-state check: when it is skipped, and how it waits out the pending sign-in.

describe('the conformance test', () => {
  it.each([
    ['without signInLifetimeSeconds', undefined],
    ['with a signInLifetimeSeconds above 60', 61],
  ])('skips the expired-state check %s and names the field', async (_, signInLifetimeSeconds) => {
    const { signInLifetimeSeconds: _fixtureLifetime, ...config } = fixtureConfig(4999);
    const check = checks.find((candidate) => candidate.id === 'state-expired')!;

    const outcome = await check.run({
      config: { ...config, ...(signInLifetimeSeconds === undefined ? {} : { signInLifetimeSeconds }) },
      issuer: {} as TestIssuer,
    });

    expect(outcome.verdict).toBe('skipped');
    expect(outcome.hint).toMatch(/signInLifetimeSeconds/);
  });

  it('waits out the pending sign-in from its creation when starting the sign-in takes longer than the margin', async () => {
    // An application whose sign-in start takes 2.5 s before it creates the
    // pending sign-in, with a lifetime of 1 s: the authorization response must
    // arrive after that pending sign-in expired, so the application rejects it.
    const startDelayMs = 2_500;
    const lifetimeMs = 1_000;
    const pending = new Map<string, number>();
    const sessions = new Set<string>();
    const application = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (url.pathname === '/auth/login') {
          await delay(startDelayMs);
          const state = crypto.randomUUID();
          pending.set(state, Date.now() + lifetimeMs);
          const authorization = new URL(`${issuer.issuer}/protocol/openid-connect/auth`);
          authorization.search = new URLSearchParams({ response_type: 'code', client_id: issuer.clientId,
            redirect_uri: redirectUri, scope: 'openid', state }).toString();
          response.writeHead(302, { location: authorization.href }).end();
        } else if (url.pathname === '/auth/callback') {
          const state = url.searchParams.get('state') ?? '';
          const expiresAt = pending.get(state);
          pending.delete(state);
          if (expiresAt === undefined || expiresAt <= Date.now()) {
            response.writeHead(400).end();
            return;
          }
          sessions.add(state);
          response.writeHead(303, { location: '/', 'set-cookie': `session=${state}; Path=/` }).end();
        } else if (url.pathname === '/api/me') {
          const session = /session=([^;]+)/.exec(request.headers.cookie ?? '')?.[1];
          response.writeHead(session !== undefined && sessions.has(session) ? 200 : 401).end();
        } else {
          response.writeHead(404).end();
        }
      })();
    });
    application.listen(0, 'localhost');
    await once(application, 'listening');
    const port = (application.address() as AddressInfo).port;
    const config = { ...fixtureConfig(port), signInLifetimeSeconds: lifetimeMs / 1_000 };
    const redirectUri = new URL(config.paths.callback, config.baseUrl).href;
    const issuer = await createTestIssuer({ clientId: 'app-slow-sign-in', clientType: 'confidential',
      clientSecret: 'secret', redirectUri });
    try {
      const check = checks.find((candidate) => candidate.id === 'state-expired')!;

      const outcome = await check.run({ config, issuer });

      expect(outcome.verdict, outcome.observations.join(' ')).toBe('passed');
    } finally {
      await issuer.close();
      application.close();
    }
  }, 20_000);
});
