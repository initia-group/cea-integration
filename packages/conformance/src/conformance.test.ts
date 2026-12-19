import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { checks } from './checks.js';
import { formatSummary, runConformance } from './run.js';
import { createTestIssuer } from './test-issuer.js';
import type { TestIssuer } from './test-issuer.js';
import type { ConformanceReport } from './run.js';
import type { ClientType } from './contract.js';
import { fixtureConfig, fixtureDefects, fixtureDirectory } from './testing/fixture-defects.js';
import type { FixtureDefect } from './testing/fixture-defects.js';
import { freePort } from './testing/free-port.js';

// The conformance test against a running relying party: a small fixture
// derived from the reference application, correct or with one deliberate defect.

async function runFixture(
  defect?: FixtureDefect, clientType: ClientType = 'confidential', responseMode: 'query' | 'form_post' = 'query',
  options: Readonly<Record<string, string>> = {},
): Promise<ConformanceReport> {
  const port = await freePort();
  return runConformance({
    config: fixtureConfig(port, clientType),
    directory: fixtureDirectory,
    environment: {
      ...options, PORT: String(port), ...(defect === undefined ? {} : { CEA_FIXTURE_DEFECT: defect }),
      ...(responseMode === 'form_post' ? { CEA_FIXTURE_RESPONSE_MODE: 'form_post' } : {}),
    },
    readinessTimeoutMs: 20_000,
  });
}

const failedObligations = (report: ConformanceReport): string[] =>
  [...new Set(report.checks.filter((check) => check.verdict === 'failed').map((check) => check.obligation))];

const skippedChecks = (report: ConformanceReport): string[] =>
  report.checks.filter((check) => check.verdict === 'skipped').map((check) => check.id);

/** Checks of the sign-in's binding to its `state` and `nonce` (contract, "Sign-in"). */
const bindingChecks = [
  ['cross-site-callback', 'CEA-SIGNIN-03'],
  ['state-missing', 'CEA-SIGNIN-03'],
  ['state-unknown', 'CEA-SIGNIN-03'],
  ['state-reused', 'CEA-SIGNIN-03'],
  ['state-other-browser', 'CEA-SIGNIN-03'],
  ['state-expired', 'CEA-SIGNIN-03'],
  ['nonce-mismatch', 'CEA-SIGNIN-03'],
];

/** Checks of algorithm confusion, token type and ID-token validation (contract, "Tokens and claims"). */
const tokenValidationChecks = [
  ['token-unsigned', 'CEA-TOKEN-01'],
  ['token-hmac-public-key', 'CEA-TOKEN-01'],
  ['token-type', 'CEA-TOKEN-05'],
  ['id-token-signature', 'CEA-TOKEN-06'],
  ['id-token-issuer', 'CEA-TOKEN-06'],
  ['id-token-audience', 'CEA-TOKEN-06'],
  ['id-token-unsigned', 'CEA-TOKEN-06'],
  ['id-token-hmac-public-key', 'CEA-TOKEN-06'],
];

const backChannelLogoutChecks = [
  ['logout-endpoint', 'CEA-LOGOUT-01'],
  ['logout-invalid-token', 'CEA-LOGOUT-02'],
  ['logout-by-sid', 'CEA-LOGOUT-03'],
  ['logout-by-sub', 'CEA-LOGOUT-03'],
  ['logout-boundary-access', 'CEA-LOGOUT-04'],
  ['logout-boundary-availability', 'CEA-LOGOUT-04'],
  ['logout-boundary-account', 'CEA-LOGOUT-04'],
  ['logout-missing-version', 'CEA-LOGOUT-04'],
  ['logout-without-boundaries', 'CEA-LOGOUT-04'],
  ['logout-replay', 'CEA-LOGOUT-05'],
  ['logout-acknowledgement', 'CEA-LOGOUT-06'],
  ['logout-during-sign-in', 'CEA-LOGOUT-07'],
  ['logout-during-refresh', 'CEA-LOGOUT-07'],
];

/**
 * The exact checks each defect fails, so that a check that stops detecting its
 * defect is noticed even while a sibling check of the same obligation still
 * fails (#307), and the checks it leaves unobservable (skipped).
 */
const defectFailures: Record<FixtureDefect, {
  failed: string[]; skipped?: string[]; clientType?: ClientType;
  /** What the first failure observes; an HTTP status by default. */
  observation?: RegExp;
}> = {
  'no-openid': { failed: ['sign-in'] },
  'no-openid-untyped-access-token': { failed: ['sign-in'] },
  'missing-state-accepted': { failed: ['state-missing'] },
  'unknown-state-accepted': { failed: ['state-unknown'] },
  'reused-state-accepted': { failed: ['state-reused'] },
  'expired-state-accepted': { failed: ['state-expired'] },
  'sign-in-keyed-by-state': { failed: ['state-other-browser'] },
  'unchecked-nonce': { failed: ['nonce-mismatch'] },
  'form-post-lax-binding-cookie': { failed: ['cross-site-callback'] },
  'unverified-signature': { failed: ['token-signature', 'token-unsigned', 'token-hmac-public-key'] },
  'unchecked-issuer': { failed: ['token-issuer'] },
  'unchecked-audience': { failed: ['token-audience'] },
  'unchecked-authorized-party': { failed: ['token-authorized-party'] },
  'expiry-from-expires-in': { failed: ['token-expired'] },
  'unsigned-token-accepted': { failed: ['token-unsigned'] },
  'public-key-hmac-accepted': { failed: ['token-hmac-public-key'] },
  'untyped-access-token': { failed: ['token-type'] },
  'id-token-as-bearer': { failed: ['token-type'] },
  'unverified-id-token-signature': { failed: ['id-token-signature', 'id-token-unsigned', 'id-token-hmac-public-key'] },
  'unchecked-id-token-issuer': { failed: ['id-token-issuer'] },
  'unchecked-id-token-audience': { failed: ['id-token-audience'] },
  'unsigned-id-token-accepted': { failed: ['id-token-unsigned'] },
  'public-key-hmac-id-token-accepted': { failed: ['id-token-hmac-public-key'] },
  'session-on-access-denied': { failed: ['access-denied'] },
  'session-on-failed-code-exchange': { failed: ['code-exchange-failure'] },
  'retried-code-exchange': { failed: ['code-exchange-failure'] },
  // An application that never refreshes cannot be observed by the checks that need a refresh.
  'session-beyond-expiry': { failed: ['session-lifetime'],
    skipped: ['refresh-single-flight', 'refresh-rotation', 'refresh-failure', 'logout-during-refresh'] },
  'unserialized-refresh': { failed: ['refresh-single-flight'] },
  'reused-refresh-token': { failed: ['refresh-rotation'] },
  'session-kept-after-failed-refresh': { failed: ['refresh-failure'] },
  // Without a valid sign-in, every check that needs one is skipped; back-channel logout does not apply.
  'public-client-without-pkce': { clientType: 'public', failed: ['sign-in'], observation: /answered invalid_request \(error_description: Missing parameter: code_challenge_method\)/, skipped: [
    ...bindingChecks.map(([id]) => id!), 'token-signature', 'token-issuer', 'token-audience', 'token-authorized-party',
    'token-expired', ...tokenValidationChecks.map(([id]) => id!), 'access-denied', 'code-exchange-failure',
    'session-lifetime', 'refresh-single-flight', 'refresh-rotation', 'refresh-failure',
  ] },
  // No valid logout token is acknowledged, so no check can observe which sessions a logout ends.
  'logout-endpoint-requires-csrf-token': { failed: ['logout-endpoint'],
    skipped: backChannelLogoutChecks.map(([id]) => id!).filter((id) => id !== 'logout-endpoint' && id !== 'logout-invalid-token') },
  'unverified-logout-token': { failed: ['logout-invalid-token'] },
  'unsigned-logout-token-accepted': { failed: ['logout-invalid-token'] },
  'public-key-hmac-logout-token-accepted': { failed: ['logout-invalid-token'] },
  'unchecked-logout-token-issuer': { failed: ['logout-invalid-token'] },
  'unchecked-logout-token-audience': { failed: ['logout-invalid-token'] },
  'expired-logout-token-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-without-event-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-with-nonce-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-without-sid-and-sub-accepted': { failed: ['logout-invalid-token'] },
  'invalid-logout-boundary-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-without-jti-accepted': { failed: ['logout-invalid-token'] },
  'unchecked-logout-token-type': { failed: ['logout-invalid-token'] },
  'logout-token-without-iat-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-without-exp-accepted': { failed: ['logout-invalid-token'] },
  'future-logout-token-accepted': { failed: ['logout-invalid-token'] },
  'sid-only': { failed: ['logout-by-sub'] },
  'sid-ignored': { failed: ['logout-by-sid'] },
  'ignored-boundary': { failed: ['logout-boundary-access', 'logout-boundary-availability', 'logout-boundary-account',
    'logout-missing-version'] },
  'missing-version-kept': { failed: ['logout-missing-version'] },
  // The checks of replay and acknowledgement deliver a token without boundaries, whose effect they then cannot observe.
  'boundaryless-logout-ignored': { failed: ['logout-without-boundaries'], skipped: ['logout-replay', 'logout-acknowledgement'] },
  'no-replay-idempotence': { failed: ['logout-replay'] },
  'acknowledged-before-applied': { failed: ['logout-acknowledgement'] },
  'resurrection-race': { failed: ['logout-during-sign-in', 'logout-during-refresh'] },
};

describe('the conformance test', () => {
  it('passes a correct confidential relying party and reports every check against contract 0.1.0', async () => {
    const report = await runFixture();

    expect(report.error).toBeUndefined();
    expect(report).toMatchObject({
      tool: { name: '@initia-group/cea-conformance', version: '0.1.0' },
      contractVersion: '0.1.0',
      clientType: 'confidential',
      verdict: 'passed',
      summary: { passed: 40, failed: 0, skipped: 0, notApplicable: 0 },
    });
    expect(report.checks.map((check) => [check.id, check.obligation])).toEqual([
      ['sign-in', 'CEA-SIGNIN-01'],
      ...bindingChecks,
      ['token-signature', 'CEA-TOKEN-01'],
      ['token-issuer', 'CEA-TOKEN-02'],
      ['token-audience', 'CEA-TOKEN-03'],
      ['token-authorized-party', 'CEA-TOKEN-03'],
      ['token-expired', 'CEA-TOKEN-04'],
      ...tokenValidationChecks,
      ['access-denied', 'CEA-DENY-01'],
      ['code-exchange-failure', 'CEA-DENY-02'],
      ['session-lifetime', 'CEA-SESSION-01'],
      ['refresh-single-flight', 'CEA-REFRESH-01'],
      ['refresh-rotation', 'CEA-REFRESH-02'],
      ['refresh-failure', 'CEA-REFRESH-03'],
      ...backChannelLogoutChecks,
    ]);
    for (const check of report.checks) {
      expect(check.observations.length, check.id).toBeGreaterThan(0);
      expect(check.contractSection, check.id).toMatch(
        /^https:\/\/github\.com\/initia-group\/cea-integration\/blob\/main\/docs\/integration-contract\.md#[a-z-]+$/);
      expect(check.contractSectionHeading, check.id).toMatch(/^[A-Z]/);
    }
  });

  it.each(['confidential', 'public'] as const)(
    'passes a %s relying party that receives the authorization response as a form post on a POST-only callback',
    async (clientType) => {
      const report = await runFixture(undefined, clientType, 'form_post');

      expect(report.error).toBeUndefined();
      expect(report.verdict).toBe('passed');
      expect(report.summary).toMatchObject(clientType === 'confidential'
        ? { passed: 40, failed: 0, skipped: 0 } : { passed: 27, failed: 0, skipped: 0 });
    },
  );

  it.each(['confidential', 'public'] as const)(
    'fails a %s form-post relying party with a SameSite=Lax binding cookie under CEA-SIGNIN-03 only, naming the cookie',
    async (clientType) => {
      const report = await runFixture('form-post-lax-binding-cookie', clientType);

      expect(failedObligations(report)).toEqual(['CEA-SIGNIN-03']);
      expect(skippedChecks(report)).toEqual([]);
      const failures = report.checks.filter((check) => check.verdict === 'failed');
      expect(failures.map((check) => check.id)).toEqual(['cross-site-callback']);
      expect(failures[0]!.observations.join(' ')).toMatch(/withheld the cookie login: login is SameSite=Lax, which browsers send with a cross-site POST only when it is SameSite=None; Secure/);
      expect(report.checks.find((check) => check.id === 'sign-in')?.verdict).toBe('passed');
    },
  );

  // The checks that wait for the access token to expire measure from the token the issuer issued, and an
  // application may refresh at any time before the expiry (#312).
  const expiryChecks = ['session-lifetime', 'refresh-single-flight', 'refresh-rotation', 'refresh-failure', 'logout-during-refresh'];
  const verdictsOf = (report: ConformanceReport, ids: readonly string[]): string[][] =>
    report.checks.filter((check) => ids.includes(check.id)).map((check) => [check.id, check.verdict]);

  it.concurrent('passes a correct relying party whose sign-in start takes 3 seconds, including every check that waits for the access token to expire', async () => {
    const report = await runFixture(undefined, 'confidential', 'query', { CEA_FIXTURE_SIGN_IN_DELAY_MS: '3000' });

    expect(report.error).toBeUndefined();
    expect(verdictsOf(report, expiryChecks)).toEqual(expiryChecks.map((id) => [id, 'passed']));
    expect(report.summary).toMatchObject({ passed: 40, failed: 0, skipped: 0 });
  }, 300_000);

  it.concurrent('passes a correct relying party that refreshes 60 seconds ahead of the expiry, including the refresh and session-lifetime checks', async () => {
    const report = await runFixture(undefined, 'confidential', 'query', { CEA_FIXTURE_REFRESH_AHEAD_SECONDS: '60' });

    expect(report.error).toBeUndefined();
    expect(verdictsOf(report, expiryChecks)).toEqual(expiryChecks.map((id) => [id, 'passed']));
    expect(report.summary).toMatchObject({ passed: 40, failed: 0, skipped: 0 });
  }, 300_000);

  it('fails a relying party that finds the pending sign-in by its state instead of the binding cookie in state-other-browser only', async () => {
    const report = await runFixture('sign-in-keyed-by-state');

    const failures = report.checks.filter((check) => check.verdict === 'failed');
    expect(failures.map((check) => [check.id, check.obligation])).toEqual([['state-other-browser', 'CEA-SIGNIN-03']]);
    expect(failures[0]!.observations.join(' ')).toMatch(/without the cookies of the browser that started the sign-in/);
    expect(skippedChecks(report)).toEqual([]);
  });

  it('fails the binding checks of a form-post relying party that accepts a missing state', async () => {
    // The checks alter the form post's parameters as they alter a query's.
    const report = await runFixture('missing-state-accepted', 'confidential', 'form_post');

    expect(failedObligations(report)).toEqual(['CEA-SIGNIN-03']);
    expect(report.checks.find((check) => check.id === 'state-missing')?.verdict).toBe('failed');
  });

  it.concurrent.each(Object.entries(fixtureDefects))(
    'fails a relying party with the defect %s under %s only, in exactly the checks of that defect',
    async (defect, obligation) => {
      const expected = defectFailures[defect as FixtureDefect];
      const report = await runFixture(defect as FixtureDefect, expected.clientType);

      expect(report.verdict).toBe('failed');
      expect(failedObligations(report)).toEqual([obligation]);
      expect(report.checks.filter((check) => check.verdict === 'failed').map((check) => check.id)).toEqual(expected.failed);
      expect(skippedChecks(report)).toEqual(expected.skipped ?? []);
      const failure = report.checks.find((check) => check.verdict === 'failed')!;
      expect(failure.hint).toBeTruthy();
      expect(failure.observations.join(' ')).toMatch(expected.observation ?? /HTTP \d{3}/);
    },
  );

  it.each([
    ['no-openid', 'confidential', 'query'],
    ['no-openid', 'confidential', 'form_post'],
    ['no-openid', 'public', 'query'],
    ['no-openid', 'public', 'form_post'],
    // Without an ID token to tell apart, a plain OAuth 2.0 sign-in may not check the access token's typ either.
    ['no-openid-untyped-access-token', 'confidential', 'query'],
  ] as const)(
    'fails a sign-in without the scope openid (%s) of a %s client under CEA-SIGNIN-01 and reports the ID-token checks as ' +
      'its consequence (response mode %s)',
    async (defect, clientType, responseMode) => {
      const report = await runFixture(defect, clientType, responseMode);

      const verdicts = (verdict: string): string[] => report.checks.filter((check) => check.verdict === verdict).map((check) => check.id);
      expect(verdicts('failed')).toEqual(['sign-in']);
      expect(report.checks[0]!.observations.join(' ')).toMatch(/without the scope openid/);
      const consequences = ['nonce-mismatch', 'token-type', 'id-token-signature', 'id-token-issuer', 'id-token-audience',
        'id-token-unsigned', 'id-token-hmac-public-key'];
      expect(verdicts('notApplicable')).toEqual(clientType === 'confidential'
        ? consequences : [...consequences, ...backChannelLogoutChecks.map(([id]) => id)]);
      for (const id of consequences) {
        expect(report.checks.find((check) => check.id === id)!.observations.join(' '), id).toMatch(/consequence of CEA-SIGNIN-01/);
      }
      expect(verdicts('skipped')).toEqual([]);
    },
  );

  it('runs only the checks of the public-client profile and reports back-channel logout as not applicable', async () => {
    const report = await runFixture(undefined, 'public');

    expect(report.error).toBeUndefined();
    expect(report).toMatchObject({ clientType: 'public', verdict: 'passed',
      summary: { passed: 27, failed: 0, skipped: 0, notApplicable: backChannelLogoutChecks.length } });
    const notApplicable = report.checks.filter((check) => check.verdict === 'notApplicable');
    expect(notApplicable.map((check) => [check.id, check.obligation])).toEqual(backChannelLogoutChecks);
    expect(report.checks.filter((check) => check.verdict !== 'notApplicable').every((check) => check.verdict === 'passed')).toBe(true);
    for (const check of notApplicable) expect(check.observations.join(' ')).toMatch(/public client/i);
  });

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

  it('reports an application that does not start, with its output', async () => {
    const port = await freePort();
    const report = await runConformance({
      config: { ...fixtureConfig(port), startCommand: 'echo "cannot start: missing configuration" && exit 3' },
      directory: fixtureDirectory,
      readinessTimeoutMs: 20_000,
    });

    expect(report.verdict).toBe('failed');
    expect(report.checks).toEqual([]);
    expect(report.error?.message).toMatch(/stopped before it was ready/);
    expect(report.error?.applicationOutput).toContain('cannot start: missing configuration');
  });

  it('stops checking and reports an application that exits during the run, with its exit and output', async () => {
    const port = await freePort();
    const report = await runConformance({
      config: fixtureConfig(port),
      directory: fixtureDirectory,
      environment: { PORT: String(port), CEA_FIXTURE_CRASH_ON_CALLBACK: 'true' },
      readinessTimeoutMs: 20_000,
    });

    expect(report.verdict).toBe('failed');
    expect(report.error?.message).toMatch(/exited during the run \(exit code 7\)/);
    expect(report.error?.applicationOutput).toContain('fatal: the session store is unreachable');
    expect(report.checks.filter((check) => check.verdict === 'failed' || check.verdict === 'skipped')).toEqual([]);
    expect(report.checks.map((check) => check.id)).not.toContain('sign-in');
  });

  it('checks nothing and names the URL when another process already answers at the readiness URL', async () => {
    const port = await freePort();
    const foreign = createServer((_request, response) => { response.end('the developer\'s dev server'); });
    await new Promise<void>((accept) => foreign.listen(port, 'localhost', accept));
    try {
      const report = await runConformance({
        config: { ...fixtureConfig(port), startCommand: 'echo "started" && sleep 30' },
        directory: fixtureDirectory,
        readinessTimeoutMs: 20_000,
      });

      expect(report.verdict).toBe('failed');
      expect(report.checks).toEqual([]);
      expect(report.error?.message).toContain(`http://localhost:${port}/ready`);
      expect(report.error?.message).toMatch(/already answers/);
    } finally {
      foreign.close();
    }
  });

  it('reports a line the application writes in two writes as one line', async () => {
    const port = await freePort();
    const report = await runConformance({
      config: { ...fixtureConfig(port), startCommand: "printf 'CLIENT_SECRET=first-'; sleep 0.3; printf 'second\\nlast'; sleep 0.3; exit 3" },
      directory: fixtureDirectory,
      readinessTimeoutMs: 20_000,
    });

    expect(report.error?.applicationOutput).toEqual(['CLIENT_SECRET=first-second', 'last']);
  });

  it('names the contract section of every failed or skipped check and a hint for a failure caused by an exception', async () => {
    const port = await freePort();
    // Ready, but drops the connection of every other request, so that the sign-in check meets an exception.
    const application = `require('node:http').createServer((request, response) => request.url === '/ready' ` +
      `? response.end('ok') : request.socket.destroy()).listen(${port}, 'localhost')`;
    const report = await runConformance({
      config: { ...fixtureConfig(port), startCommand: `"${process.execPath}" -e "${application}"` },
      directory: fixtureDirectory,
      readinessTimeoutMs: 20_000,
    });

    const signIn = report.checks.find((check) => check.id === 'sign-in');
    expect(signIn).toMatchObject({ verdict: 'failed', contractSectionHeading: 'Sign-in' });
    expect(signIn?.observations.join(' ')).toMatch(/could not talk to the application/);
    expect(signIn?.hint).toMatch(/\S/);
    const summary = formatSummary(report);
    const unsuccessful = report.checks.filter((check) => check.verdict === 'failed' || check.verdict === 'skipped');
    expect(unsuccessful.filter((check) => check.verdict === 'skipped').length).toBeGreaterThan(0);
    const blocks = summary.split(/\n(?=\S)/);
    for (const check of unsuccessful) {
      const block = blocks.find((text) => text.includes(` ${check.title}`));
      expect(block, check.id).toContain(`See ${check.contractSectionHeading}: ${check.contractSection}`);
    }
  });
});
