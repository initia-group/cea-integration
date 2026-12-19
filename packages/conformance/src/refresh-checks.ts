import { failed, passed, skipped } from './check.js';
import type { Check, CheckOutcome } from './check.js';
import type { ConformanceConfig } from './config.js';
import { obligations } from './contract.js';
import { grantsAccess, protectedStatus, signIn, untilAccessTokenExpired } from './sign-in.js';
import type { SignInAttempt } from './sign-in.js';
import type { SignInRecord } from './test-issuer.js';

// Refresh checks (contract, "Sessions and refresh"). Each sign-in gets a
// short-lived access token, so that the application must refresh during the
// check. The test issuer rotates and rejects refresh tokens like CEA's
// Keycloak: a used refresh token fails and ends the refresh session. The
// checks wait for the latest access token's exp as the issuer recorded it, and
// an application may refresh at any time before it (product decision of
// 2026-12-18, #312).

/** Short enough to wait for, long enough to be used once before it expires. */
const lifetimeSeconds = 3;
/** Concurrent requests of one session after the access token expired. */
const concurrentRequests = 5;
/** Keeps the refresh in flight while the concurrent requests arrive. */
const refreshLatencyMs = 500;

function startFailure(attempt: SignInAttempt, config: ConformanceConfig): string {
  return attempt.failure ?? `The callback ${config.paths.callback} answered HTTP ${attempt.callbackStatus}.`;
}

const refreshes = (record: SignInRecord | undefined): string =>
  `Refresh requests: ${record?.refreshRequests ?? 0}; of them presenting an already used refresh token: ` +
  `${record?.reusedRefreshTokens ?? 0}; after the access token expired: ${record?.refreshesAfterExpiry ?? 0}; arriving while another refresh of the session was unanswered: ` +
  `${record?.overlappingRefreshes ?? 0}.`;

/**
 * Signs in under the given refresh behavior and confirms access before the
 * access token expires; returns an outcome instead when that is not possible.
 */
async function signedIn(config: ConformanceConfig, attempt: SignInAttempt, setup: string): Promise<CheckOutcome | undefined> {
  if (attempt.callbackStatus === undefined) return skipped([setup, startFailure(attempt, config)]);
  const before = await protectedStatus(config, attempt.browser);
  if (grantsAccess(before)) return undefined;
  return skipped([setup, `GET ${config.paths.protectedResource} answered HTTP ${before} before the access token expired, ` +
    'so no refresh could be observed.']);
}

const singleFlightCheck: Check = {
  id: 'refresh-single-flight',
  title: 'Concurrent requests of one session share a single refresh',
  obligation: obligations.refreshSerialized,
  needsSignIn: true,
  async run({ config, issuer }) {
    const attempt = await signIn(config, issuer, { accessTokenLifetimeSeconds: lifetimeSeconds, refresh: 'rotate', refreshLatencyMs });
    const setup = `The access token lived ${lifetimeSeconds} s; each refresh took ${refreshLatencyMs} ms and rotated the ` +
      'refresh token; presenting a used refresh token failed and ended the refresh session, as at CEA.';
    const unobservable = await signedIn(config, attempt, setup);
    if (unobservable !== undefined) return unobservable;
    const record = attempt.record;
    await untilAccessTokenExpired(record);
    const refreshesBefore = record?.refreshRequests ?? 0;
    const overlapsBefore = record?.overlappingRefreshes ?? 0;
    const statuses = await Promise.all(Array.from({ length: concurrentRequests },
      () => protectedStatus(config, attempt.browser)));
    const requests = `${concurrentRequests} concurrent GET ${config.paths.protectedResource} after the access token ` +
      `expired answered HTTP ${statuses.join(', HTTP ')}.`;
    if ((record?.refreshRequests ?? 0) === refreshesBefore) {
      return skipped([setup, requests, 'The application did not refresh, so serialization could not be observed.']);
    }
    const hint = 'Run at most one refresh per local session at a time: requests that arrive while it runs wait for its ' +
      'result and use the rotated tokens instead of presenting the same refresh token again. With several processes, ' +
      'use a lock shared by them.';
    // Sequential refreshes, for example ahead of the expiry, are conforming; a reused token or overlapping refreshes are not.
    if ((record?.reusedRefreshTokens ?? 0) > 0 || (record?.overlappingRefreshes ?? 0) > overlapsBefore) {
      return failed(hint, setup, requests, refreshes(record));
    }
    if (!statuses.every(grantsAccess)) {
      return failed(hint, setup, requests, refreshes(record), 'The refresh succeeded, but not every waiting request was granted access.');
    }
    return passed(setup, requests, refreshes(record));
  },
};

const rotationCheck: Check = {
  id: 'refresh-rotation',
  title: 'The rotated refresh token replaces the previous one',
  obligation: obligations.refreshRotation,
  needsSignIn: true,
  async run({ config, issuer }) {
    const attempt = await signIn(config, issuer, { accessTokenLifetimeSeconds: lifetimeSeconds, refresh: 'rotate' });
    const setup = `Every access token lived ${lifetimeSeconds} s; each refresh rotated the refresh token; presenting a ` +
      'used refresh token failed and ended the refresh session, as at CEA.';
    const unobservable = await signedIn(config, attempt, setup);
    if (unobservable !== undefined) return unobservable;
    const record = attempt.record;
    await untilAccessTokenExpired(record);
    const beforeFirst = record?.refreshRequests ?? 0;
    const first = await protectedStatus(config, attempt.browser);
    const afterFirst = `GET ${config.paths.protectedResource} after the first access token expired answered HTTP ${first}.`;
    if ((record?.refreshRequests ?? 0) === beforeFirst || !grantsAccess(first)) {
      return skipped([setup, afterFirst, refreshes(record), 'No successful refresh was observed, so rotation could not be checked.']);
    }
    await untilAccessTokenExpired(record);
    const beforeSecond = record?.refreshRequests ?? 0;
    const second = await protectedStatus(config, attempt.browser);
    const afterSecond = `GET ${config.paths.protectedResource} after the refreshed access token expired answered HTTP ${second}.`;
    const hint = 'After every successful refresh, store the refresh token of the response in place of the previous one ' +
      'and never present the previous one again; CEA rejects a used refresh token and ends the refresh session.';
    if ((record?.reusedRefreshTokens ?? 0) > 0 || (record?.refreshRequests ?? 0) === beforeSecond || !grantsAccess(second)) {
      return failed(hint, setup, afterFirst, afterSecond, refreshes(record));
    }
    return passed(setup, afterFirst, afterSecond, refreshes(record));
  },
};

const failureCheck: Check = {
  id: 'refresh-failure',
  title: 'A failed refresh ends the local session',
  obligation: obligations.refreshFailure,
  needsSignIn: true,
  async run({ config, issuer }) {
    const attempt = await signIn(config, issuer,
      { accessTokenLifetimeSeconds: lifetimeSeconds, refresh: 'unavailableOnce', rotateBeforeExpiry: true });
    const setup = `Every access token lived ${lifetimeSeconds} s; refreshes before it expired rotated; the first ` +
      'refresh after it expired failed with HTTP 503 before the refresh token was checked, so that the same refresh ' +
      'token would have worked again afterwards.';
    const unobservable = await signedIn(config, attempt, setup);
    if (unobservable !== undefined) return unobservable;
    const record = attempt.record;
    await untilAccessTokenExpired(record);
    const first = await protectedStatus(config, attempt.browser);
    const afterFailure = `GET ${config.paths.protectedResource} after the access token expired answered HTTP ${first}.`;
    if ((record?.refreshesAfterExpiry ?? 0) === 0) {
      return skipped([setup, afterFailure, 'The application did not refresh, so a failed refresh could not be observed.']);
    }
    const second = await protectedStatus(config, attempt.browser);
    const later = `The next GET ${config.paths.protectedResource} answered HTTP ${second}.`;
    if (grantsAccess(first) || grantsAccess(second) || (record?.refreshesAfterExpiry ?? 0) > 1) {
      return failed('When a refresh fails, including invalid_grant, a transport failure or a lost response, end the ' +
        'local session and let the user sign in again; never retry with the same refresh token.',
      setup, afterFailure, later, refreshes(record));
    }
    return passed(setup, afterFailure, later, refreshes(record));
  },
};

/** The refresh checks in run order. */
export const refreshChecks: readonly Check[] = [singleFlightCheck, rotationCheck, failureCheck];
