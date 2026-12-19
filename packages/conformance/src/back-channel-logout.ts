import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Browser } from './browser.js';
import { failed, passed, skipped } from './check.js';
import type { Check, CheckContext, CheckOutcome } from './check.js';
import { obligations } from './contract.js';
import type { Obligation } from './contract.js';
import { grantsAccess, protectedStatus, signIn, untilAccessTokenExpired } from './sign-in.js';
import type {
  AuthorizationPlan, LogoutDelivery, LogoutTokenFault, LogoutTokenRequest, SignInRecord, VersionKind,
} from './test-issuer.js';
import { logoutTokenFaults, versionKinds } from './test-issuer.js';

/*
 * Back-channel logout checks (contract section "Back-channel logout"). They
 * apply to confidential clients only. Every check signs in its own subjects
 * and central sessions, so that the logout tokens the application keeps until
 * their expiry (CEA-LOGOUT-07) never reach the sessions of another check.
 */

/** The behavior a check needs could not be produced; the check is skipped. */
class Unobservable extends Error {}

interface LocalSession {
  readonly label: string;
  readonly browser: Browser;
  readonly record: SignInRecord;
}

const allVersions = (version: number): Record<VersionKind, number> =>
  ({ access: version, availability: version, account: version });
const newSubject = (): string => `conformance-${randomUUID()}`;
const endpointOf = ({ config }: CheckContext): string => new URL(config.paths.backChannelLogout!, config.baseUrl).href;

/** Signs in a new local session under the plan and requires that it grants access. */
async function open(context: CheckContext, label: string, plan: AuthorizationPlan): Promise<LocalSession> {
  const attempt = await signIn(context.config, context.issuer, plan);
  if (attempt.callbackStatus === undefined || attempt.record === undefined) {
    throw new Unobservable(`Session ${label} could not be signed in: ${attempt.failure ?? 'no callback'}.`);
  }
  const status = await protectedStatus(context.config, attempt.browser);
  if (!grantsAccess(status)) {
    throw new Unobservable(`After signing in session ${label}, GET ${context.config.paths.protectedResource} ` +
      `answered HTTP ${status}, so the effect of a logout could not be observed.`);
  }
  return { label, browser: attempt.browser, record: attempt.record };
}

const answered = (delivery: LogoutDelivery): string =>
  delivery.status === undefined ? `failed: ${delivery.failure}` : `answered HTTP ${delivery.status}`;

function describeToken({ sessionId, boundary }: LogoutTokenRequest): string {
  const addressing = sessionId === undefined ? 'only a sub' : 'a sid and its sub';
  return boundary === undefined ? `A regular logout token (${addressing}, no boundary)`
    : `An invalidation logout token (${addressing}, cea_${boundary.kind}_version_boundary ${boundary.version})`;
}

/** Delivers a valid logout token and requires an acknowledgement. */
async function deliver(context: CheckContext, request: LogoutTokenRequest, observations: string[]): Promise<void> {
  const delivery = await context.issuer.deliverLogoutToken(endpointOf(context), context.issuer.logoutToken(request));
  observations.push(`${describeToken(request)} ${answered(delivery)}.`);
  if (!delivery.acknowledged) {
    throw new Unobservable('The application did not acknowledge a valid logout token with HTTP 200 or 204 ' +
      'within 2 seconds (see the check logout-endpoint).');
  }
}

/**
 * How long the checks of which sessions a logout ends wait for an addressed
 * session to end; whether it had ended at the acknowledgement is the concern
 * of logout-acknowledgement (CEA-LOGOUT-06) alone.
 */
const endWaitMs = 2_000;
const endPollMs = 100;

/** Protected-resource status of a session that should end, once it ended or the waiting time passed. */
async function statusOnceEnded(context: CheckContext, session: LocalSession): Promise<number> {
  const deadline = Date.now() + endWaitMs;
  for (;;) {
    const status = await protectedStatus(context.config, session.browser);
    if (!grantsAccess(status) || Date.now() >= deadline) return status;
    await delay(endPollMs);
  }
}

/**
 * Protected-resource status of each session, described for the report; the
 * sessions that should end are given time to end before the others are asked.
 */
async function statuses(context: CheckContext, ended: readonly LocalSession[], kept: readonly LocalSession[],
  observations: string[]): Promise<Map<LocalSession, number>> {
  const result = new Map<LocalSession, number>();
  for (const session of ended) result.set(session, await statusOnceEnded(context, session));
  for (const session of kept) result.set(session, await protectedStatus(context.config, session.browser));
  const sessions = [...ended, ...kept];
  observations.push(`Then GET ${context.config.paths.protectedResource} answered ${sessions
    .map((session) => `HTTP ${result.get(session)} for ${session.label}`).join(', ')}.`);
  return result;
}

/**
 * Runs a check that expects some sessions to end and others to stay. `body`
 * signs in, delivers and returns the sessions that must have ended and those
 * that must still grant access.
 */
function sessionCheck(definition: {
  readonly id: string;
  readonly title: string;
  readonly obligation: Obligation;
  readonly hint: string;
  body(context: CheckContext, observations: string[]): Promise<{ ended: LocalSession[]; kept: LocalSession[] }>;
}): Check {
  return check(definition.id, definition.title, definition.obligation, async (context, observations) => {
    const { ended, kept } = await definition.body(context, observations);
    const status = await statuses(context, ended, kept, observations);
    const survived = ended.filter((session) => grantsAccess(status.get(session)!));
    const lost = kept.filter((session) => !grantsAccess(status.get(session)!));
    if (survived.length + lost.length === 0) return passed(...observations);
    if (survived.length > 0) observations.push(`Not ended although addressed: ${survived.map((s) => s.label).join(', ')}.`);
    if (lost.length > 0) observations.push(`Ended although not addressed: ${lost.map((s) => s.label).join(', ')}.`);
    return failed(definition.hint, ...observations);
  });
}

function check(id: string, title: string, obligation: Obligation,
  run: (context: CheckContext, observations: string[]) => Promise<CheckOutcome>): Check {
  return {
    id, title, obligation, needsSignIn: true,
    async run(context) {
      const observations: string[] = [];
      try {
        return await run(context, observations);
      } catch (failure) {
        if (failure instanceof Unobservable) return skipped([...observations, failure.message]);
        throw failure;
      }
    },
  };
}

const addressingHint = 'Select the sessions of a logout token by its sid when it carries one, otherwise by its sub, ' +
  'and keep both with every local session; never end sessions the token does not address.';
const boundaryHint = 'For every cea_<kind>_version_boundary of a logout token, end only the addressed sessions whose ' +
  'stored cea_<kind>_version (from the latest ID token) is below the boundary or missing; keep the others. ' +
  'A token without boundary claims ends every addressed session.';
const raceHint = 'Keep every validated logout token until its exp and apply it to each session a sign-in or refresh ' +
  'stores afterwards; after a refresh, store the result only if the session still exists.';

const endpointCheck = check('logout-endpoint',
  'The back-channel logout endpoint acknowledges a valid logout token', obligations.logoutEndpoint,
  async (context, observations) => {
    const session = await open(context, 'A', { subject: newSubject() });
    const request = { sessionId: session.record.sessionId, subject: session.record.subject };
    const delivery = await context.issuer.deliverLogoutToken(endpointOf(context), context.issuer.logoutToken(request));
    observations.push(`${describeToken(request)}, POSTed form-encoded without cookies to ` +
      `${context.config.paths.backChannelLogout}, ${answered(delivery)}.`);
    if (delivery.acknowledged) return passed(...observations);
    return failed('Accept POST requests with the form-encoded parameter logout_token at the registered back-channel ' +
      'logout path without cookies or CSRF tokens, and answer 200 or 204 within 2 seconds once the token is applied.',
    ...observations);
  });

const faultDescriptions: Record<LogoutTokenFault, string> = {
  signature: 'signed by a foreign key under the issuer\'s key ID',
  issuer: 'with another issuer',
  audience: 'for another audience',
  expired: 'expired 10 minutes ago',
  missingEvent: 'without the back-channel logout event',
  nonce: 'carrying a nonce',
  missingSessionAndSubject: 'without sid and sub',
  invalidBoundary: 'with the boundary 0',
  missingTokenId: 'without jti',
  type: 'with the header typ JWT instead of logout+jwt',
  missingIssuedAt: 'without iat',
  missingExpiry: 'without exp',
  futureIssuedAt: 'issued (iat) 10 minutes in the future',
  unsigned: 'unsigned (alg none, typ logout+jwt)',
  publicKeyHmac: 'signed with HS256 under the issuer\'s public key (typ logout+jwt)',
};

const invalidTokenCheck = check('logout-invalid-token',
  'Invalid logout tokens are rejected with HTTP 400 and change no session', obligations.logoutValidation,
  async (context, observations) => {
    const subject = newSubject();
    const versions = allVersions(1);
    let session = await open(context, 'A', { subject, versions });
    const problems: string[] = [];
    for (const fault of logoutTokenFaults) {
      const token = context.issuer.logoutToken({ sessionId: session.record.sessionId, subject,
        boundary: { kind: 'access', version: 2 }, fault });
      const delivery = await context.issuer.deliverLogoutToken(endpointOf(context), token);
      const status = await protectedStatus(context.config, session.browser);
      const ended = !grantsAccess(status);
      observations.push(`A logout token ${faultDescriptions[fault]} addressing the session ${answered(delivery)}; ` +
        `the session then answered HTTP ${status}.`);
      if (delivery.status !== 400) problems.push(`${fault}: not answered with HTTP 400`);
      if (ended) {
        problems.push(`${fault}: the session ended`);
        session = await open(context, 'A', { subject, versions });
      }
    }
    if (problems.length === 0) return passed(...observations);
    return failed('Before changing any session, verify the logout token\'s RS256 signature against the discovered keys ' +
      '(never alg none or an HMAC keyed with a public key), iss, ' +
      'aud, iat, exp, a non-empty jti, the back-channel logout event, sid or sub, the absence of nonce, the header typ ' +
      'logout+jwt when present and that every boundary is a positive integer; answer an invalid token with HTTP 400.', ...observations,
    `Violations: ${problems.join('; ')}.`);
  });

const bySessionCheck = sessionCheck({
  id: 'logout-by-sid',
  title: 'A logout token with sid ends only the sessions of that sid',
  obligation: obligations.logoutAddressing,
  hint: addressingHint,
  async body(context, observations) {
    const subject = newSubject();
    const versions = allVersions(1);
    const addressed = await open(context, 'session A (the token\'s sid)', { subject, versions });
    const other = await open(context, 'session B (same sub, other sid)', { subject, versions });
    // A boundary all sessions are below, so that only the addressing decides (logout-without-boundaries covers none).
    await deliver(context, { sessionId: addressed.record.sessionId, subject, boundary: { kind: 'access', version: 2 } },
      observations);
    return { ended: [addressed], kept: [other] };
  },
});

const bySubjectCheck = sessionCheck({
  id: 'logout-by-sub',
  title: 'A logout token without sid ends the sessions of its sub',
  obligation: obligations.logoutAddressing,
  hint: addressingHint,
  async body(context, observations) {
    const subject = newSubject();
    const versions = allVersions(1);
    const first = await open(context, 'session A (the token\'s sub)', { subject, versions });
    const second = await open(context, 'session B (the token\'s sub, other sid)', { subject, versions });
    const other = await open(context, 'session C (other sub)', { subject: newSubject(), versions });
    await deliver(context, { subject, boundary: { kind: 'access', version: 2 } }, observations);
    return { ended: [first, second], kept: [other] };
  },
});

const boundaryCheck = (kind: VersionKind): Check => sessionCheck({
  id: `logout-boundary-${kind}`,
  title: `cea_${kind}_version_boundary ends only sessions below the boundary`,
  obligation: obligations.logoutBoundaries,
  hint: boundaryHint,
  async body(context, observations) {
    const subject = newSubject();
    const sessionId = randomUUID();
    const before = await open(context, `session A (cea_${kind}_version 1)`, { subject, sessionId, versions: allVersions(1) });
    const restored = await open(context, `session B (cea_${kind}_version 2, restored in the same central session)`,
      { subject, sessionId, versions: { ...allVersions(1), [kind]: 2 } });
    await deliver(context, { sessionId, subject, boundary: { kind, version: 2 } }, observations);
    return { ended: [before], kept: [restored] };
  },
});

const missingVersionCheck = sessionCheck({
  id: 'logout-missing-version',
  title: 'A boundary ends a session that has no version of its kind',
  obligation: obligations.logoutBoundaries,
  hint: boundaryHint,
  async body(context, observations) {
    const subject = newSubject();
    const sessionId = randomUUID();
    const missing = await open(context, 'session A (ID token without cea_access_version)',
      { subject, sessionId, versions: { availability: 1, account: 1 } });
    const restored = await open(context, 'session B (cea_access_version 2)',
      { subject, sessionId, versions: { ...allVersions(1), access: 2 } });
    await deliver(context, { sessionId, subject, boundary: { kind: 'access', version: 2 } }, observations);
    return { ended: [missing], kept: [restored] };
  },
});

const withoutBoundariesCheck = sessionCheck({
  id: 'logout-without-boundaries',
  title: 'A logout token without boundaries ends every addressed session',
  obligation: obligations.logoutBoundaries,
  hint: boundaryHint,
  async body(context, observations) {
    const subject = newSubject();
    const sessionId = randomUUID();
    const versions = allVersions(5);
    const first = await open(context, 'session A (the token\'s sid, versions 5)', { subject, sessionId, versions });
    const second = await open(context, 'session B (the token\'s sid, versions 5)', { subject, sessionId, versions });
    // Another sub, so that only the missing boundaries decide (logout-by-sid covers the addressing).
    const other = await open(context, 'session C (other sub)', { subject: newSubject(), versions });
    await deliver(context, { sessionId, subject }, observations);
    return { ended: [first, second], kept: [other] };
  },
});

const replayCheck = check('logout-replay',
  'A repeated logout token is acknowledged', obligations.logoutReplay,
  async (context, observations) => {
    const subject = newSubject();
    const addressed = await open(context, 'session A (the token\'s sid)', { subject });
    const request = { sessionId: addressed.record.sessionId, subject };
    const token = context.issuer.logoutToken(request);
    const first = await context.issuer.deliverLogoutToken(endpointOf(context), token);
    observations.push(`${describeToken(request)} ${answered(first)}.`);
    if (!first.acknowledged) throw new Unobservable('The first delivery was not acknowledged (see the check logout-endpoint).');
    const repeated = await context.issuer.deliverLogoutToken(endpointOf(context), token);
    observations.push(`The same token (same jti) delivered again ${answered(repeated)}.`);
    const status = await statuses(context, [addressed], [], observations);
    if (grantsAccess(status.get(addressed)!)) {
      throw new Unobservable('The addressed session did not end, so the replay could not be observed (see logout-by-sid).');
    }
    if (repeated.acknowledged) return passed(...observations);
    return failed('Acknowledge a repeated logout token (same jti) with HTTP 200 or 204, since CEA counts any other ' +
      'answer as a failed delivery; record the jti of every applied token at least until its exp so that the ' +
      'repetition is recognized and not applied again.', ...observations);
  });

const acknowledgementCheck = check('logout-acknowledgement',
  'A logout is acknowledged only after the addressed session has ended', obligations.logoutAcknowledgement,
  async (context, observations) => {
    const session = await open(context, 'A', { subject: newSubject() });
    const request = { sessionId: session.record.sessionId, subject: session.record.subject };
    await deliver(context, request, observations);
    const atAcknowledgement = await protectedStatus(context.config, session.browser);
    observations.push(`Right after the acknowledgement, GET ${context.config.paths.protectedResource} answered ` +
      `HTTP ${atAcknowledgement} for the addressed session.`);
    if (!grantsAccess(atAcknowledgement)) return passed(...observations);
    const later = await statusOnceEnded(context, session);
    if (grantsAccess(later)) {
      throw new Unobservable(`The addressed session still answered HTTP ${later} after ${endWaitMs / 1_000} s, so ` +
        'the order of acknowledgement and logout could not be observed (see logout-by-sid).');
    }
    observations.push(`The session ended only afterwards: GET ${context.config.paths.protectedResource} later ` +
      `answered HTTP ${later}.`);
    return failed('Apply a logout token, ending every session it addresses, before answering HTTP 200 or 204; ' +
      'CEA does not retry an acknowledged delivery. Answer with another status when the token cannot be applied.',
    ...observations);
  });

/**
 * Lets a check hold the issuer's token response until it has delivered a
 * logout token; only the first grant of the kind that `holds` selects is held.
 */
function tokenResponseGate(
  grant: 'authorization_code' | 'refresh_token', holds: (record: SignInRecord) => boolean = () => true,
) {
  let arrive!: (record: SignInRecord) => void;
  let release!: () => void;
  const arrived = new Promise<SignInRecord>((accept) => { arrive = accept; });
  const released = new Promise<void>((accept) => { release = accept; });
  return {
    arrived,
    release,
    beforeTokenResponse: (requested: string, record: SignInRecord): Promise<void> => {
      if (requested !== grant || !holds(record)) return Promise.resolve();
      arrive(record);
      return released;
    },
  };
}

/** The first of the promises, or undefined after the waiting time. */
async function first<T>(promises: readonly Promise<T | undefined>[], waitMs: number): Promise<T | undefined> {
  const timer = new AbortController();
  try {
    return await Promise.race([...promises, delay(waitMs, undefined, { signal: timer.signal }).catch(() => undefined)]);
  } finally {
    timer.abort();
  }
}

const arrivalWaitMs = 10_000;

const duringSignInCheck = check('logout-during-sign-in',
  'A logout during a running sign-in does not let the sign-in create the session', obligations.logoutRace,
  async (context, observations) => {
    const subject = newSubject();
    const gate = tokenResponseGate('authorization_code');
    const signingIn = signIn(context.config, context.issuer,
      { subject, versions: allVersions(1), beforeTokenResponse: gate.beforeTokenResponse });
    try {
      const record = await first([gate.arrived, signingIn.then(() => undefined)], arrivalWaitMs);
      if (record === undefined) throw new Unobservable('The application did not exchange the authorization code.');
      observations.push('The issuer held the answer to the application\'s code exchange.');
      await deliver(context, { sessionId: record.sessionId, subject, boundary: { kind: 'access', version: 2 } },
        observations);
    } finally {
      gate.release();
    }
    const attempt = await signingIn;
    const status = await protectedStatus(context.config, attempt.browser);
    observations.push(`After the code exchange completed, the callback answered HTTP ${attempt.callbackStatus} and ` +
      `GET ${context.config.paths.protectedResource} HTTP ${status}.`);
    if (grantsAccess(status)) return failed(raceHint, ...observations, 'The sign-in created the logged-out session.');
    return passed(...observations);
  });

const shortLifetimeSeconds = 3;

const duringRefreshCheck = check('logout-during-refresh',
  'A logout during a running refresh does not let the refresh keep the session', obligations.logoutRace,
  async (context, observations) => {
    const subject = newSubject();
    // Only a refresh after the expiry is held: one before it, as an application may make, is answered at once (#312).
    const gate = tokenResponseGate('refresh_token', (record) => Date.now() >= (record.accessTokenExpiries.at(-1) ?? 0) * 1_000);
    const session = await open(context, 'A', { subject, versions: allVersions(1), refresh: 'rotate',
      accessTokenLifetimeSeconds: shortLifetimeSeconds, beforeTokenResponse: gate.beforeTokenResponse });
    observations.push(`Session A signed in with an access token of ${shortLifetimeSeconds} s.`);
    // Measured from the exp of the access token the issuer issued, not from the start of the sign-in (#312).
    await untilAccessTokenExpired(session.record);
    const requesting = protectedStatus(context.config, session.browser);
    const logout = { sessionId: session.record.sessionId, subject, boundary: { kind: 'access', version: 2 } } as const;
    let raced = false;
    try {
      const record = await first([gate.arrived, requesting.then(() => undefined)], arrivalWaitMs);
      if (record !== undefined) {
        observations.push('After the access token expired, the issuer held the answer to the application\'s refresh.');
        raced = true;
        await deliver(context, logout, observations);
      }
    } finally {
      gate.release();
    }
    observations.push(`The first request after the expiry answered HTTP ${await requesting}.`);
    if (!raced) {
      throw new Unobservable('No refresh reached the issuer after the access token expired, so no refresh could race ' +
        'the logout (see session-lifetime and refresh-single-flight).');
    }
    const after = await protectedStatus(context.config, session.browser);
    observations.push(`The next GET ${context.config.paths.protectedResource} answered HTTP ${after}.`);
    if (grantsAccess(after)) return failed(raceHint, ...observations, 'The refresh kept the logged-out session.');
    return passed(...observations);
  });

/** The back-channel logout checks in run order; they apply to confidential clients only. */
export const backChannelLogoutChecks: readonly Check[] = [
  endpointCheck,
  invalidTokenCheck,
  bySessionCheck,
  bySubjectCheck,
  ...versionKinds.map(boundaryCheck),
  missingVersionCheck,
  withoutBoundariesCheck,
  replayCheck,
  acknowledgementCheck,
  duringSignInCheck,
  duringRefreshCheck,
];
