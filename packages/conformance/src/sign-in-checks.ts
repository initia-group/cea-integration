import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { failed, passed, skipped } from './check.js';
import type { Check, CheckOutcome } from './check.js';
import type { ConformanceConfig } from './config.js';
import { obligations } from './contract.js';
import { Browser } from './browser.js';
import { altered, authorizationResponse, deliver, grantsAccess, protectedStatus, signIn, stopped, withoutIdToken } from './sign-in.js';
import type { AuthorizationResponse, Callback } from './sign-in.js';
import type { SignInRecord } from './test-issuer.js';

// Checks of the sign-in's binding (contract, "Sign-in", CEA-SIGNIN-03) and of
// a failed code exchange (contract, "Access denied", CEA-DENY-02). The state
// checks alter or repeat the issuer's authorization response before the
// browser delivers it; the application must reject it before contacting the
// token endpoint, which the test issuer observes as code exchanges.

/** The longest pending-sign-in lifetime the expired-state check waits for. */
export const maximumSignInLifetimeSeconds = 60;

const exchanges = (record: SignInRecord | undefined): string =>
  `Code exchanges of this sign-in at the token endpoint: ${record?.codeExchanges ?? 0}.`;

const stateHint = 'Generate a fresh state per sign-in, bind it to the browser that started the sign-in (for example in a ' +
  'signed HttpOnly cookie referring to the pending sign-in) and find the pending sign-in through that binding, not by ' +
  'state alone, accept each authorization response at most once, expire pending sign-ins, and reject a missing, ' +
  'unknown, reused or expired state and a response delivered in another browser before contacting the token endpoint.';

/**
 * Delivers the altered authorization response in the browser that started the
 * sign-in and expects neither a code exchange nor access.
 */
async function rejected(config: ConformanceConfig, response: AuthorizationResponse, callback: Callback, setup: string): Promise<CheckOutcome> {
  const { status } = await deliver(response.browser, callback);
  const access = await protectedStatus(config, response.browser);
  const observations = [setup, `The callback ${config.paths.callback} answered HTTP ${status}.`, exchanges(response.record),
    `GET ${config.paths.protectedResource} then answered HTTP ${access}.`];
  if ((response.record?.codeExchanges ?? 0) > 0 || grantsAccess(access)) return failed(stateHint, ...observations);
  return passed(...observations);
}

const alteredStateCheck = (id: string, title: string, setup: string, alter: (parameters: URLSearchParams) => void): Check => ({
  id,
  title,
  obligation: obligations.signInBinding,
  needsSignIn: true,
  async run({ config, issuer }) {
    const response = await authorizationResponse(config, issuer, {});
    if (response.callback === undefined) return stopped(response, setup);
    return rejected(config, response, altered(response.callback, alter), setup);
  },
});

const missingStateCheck = alteredStateCheck('state-missing', 'An authorization response without state is rejected',
  'The authorization response reached the callback without its state parameter.',
  (parameters) => parameters.delete('state'));

const unknownStateCheck = alteredStateCheck('state-unknown', 'An authorization response with an unknown state is rejected',
  'The authorization response reached the callback with a state the application never issued.',
  (parameters) => parameters.set('state', randomBytes(16).toString('base64url')));

const reusedStateCheck: Check = {
  id: 'state-reused',
  title: 'An authorization response is accepted at most once',
  obligation: obligations.signInBinding,
  needsSignIn: true,
  async run({ config, issuer }) {
    const setup = 'A valid authorization response reached the callback twice in the browser that started the sign-in.';
    const response = await authorizationResponse(config, issuer, {});
    if (response.callback === undefined) return stopped(response, setup);
    const { status: first } = await deliver(response.browser, response.callback);
    const afterFirst = `The first delivery answered HTTP ${first}; ${exchanges(response.record)}`;
    if ((response.record?.codeExchanges ?? 0) !== 1) {
      return skipped([setup, afterFirst, 'The first delivery did not exchange the code once, so a repeated one could not be observed.']);
    }
    const { status: second } = await deliver(response.browser, response.callback);
    const observations = [setup, afterFirst, `The repeated delivery answered HTTP ${second}; ${exchanges(response.record)}`];
    if ((response.record?.codeExchanges ?? 0) > 1) return failed(stateHint, ...observations);
    return passed(...observations);
  },
};

/**
 * Delivers a valid, unused authorization response in a fresh browser without
 * the cookies of the browser that started the sign-in (login CSRF, #303). An
 * application that finds the pending sign-in by `state` alone, not through
 * the browser's binding, passes the other state checks but fails this one.
 */
const otherBrowserStateCheck: Check = {
  id: 'state-other-browser',
  title: 'An authorization response delivered in another browser is rejected',
  obligation: obligations.signInBinding,
  needsSignIn: true,
  async run({ config, issuer }) {
    const setup = 'A valid, unused authorization response reached the callback in a fresh browser without the cookies of ' +
      'the browser that started the sign-in.';
    const response = await authorizationResponse(config, issuer, {});
    if (response.callback === undefined) return stopped(response, setup);
    const other = new Browser(config.baseUrl);
    const { status } = await deliver(other, response.callback);
    const otherAccess = await protectedStatus(config, other);
    const startingAccess = await protectedStatus(config, response.browser);
    const observations = [setup, `The callback ${config.paths.callback} answered HTTP ${status}.`, exchanges(response.record),
      `GET ${config.paths.protectedResource} then answered HTTP ${otherAccess} in the other browser and HTTP ` +
        `${startingAccess} in the browser that started the sign-in.`];
    if ((response.record?.codeExchanges ?? 0) > 0 || grantsAccess(otherAccess) || grantsAccess(startingAccess)) {
      return failed(stateHint, ...observations);
    }
    return passed(...observations);
  },
};

const expiredStateCheck: Check = {
  id: 'state-expired',
  title: 'An authorization response of an expired sign-in is rejected',
  obligation: obligations.signInBinding,
  needsSignIn: true,
  async run({ config, issuer }) {
    const lifetime = config.signInLifetimeSeconds;
    if (lifetime === undefined || lifetime > maximumSignInLifetimeSeconds) {
      return skipped([lifetime === undefined
        ? 'The configuration names no signInLifetimeSeconds, so an expired sign-in could not be observed.'
        : `The configured signInLifetimeSeconds ${lifetime} exceeds the ${maximumSignInLifetimeSeconds} s this check waits at most.`],
      `Set signInLifetimeSeconds in the conformance configuration to how long a started sign-in of your application ` +
        `can complete, at most ${maximumSignInLifetimeSeconds} s, and start the application with that lifetime during the test.`);
    }
    const setup = `The authorization response reached the callback at least ${lifetime + 2} s after the application ` +
      `created the pending sign-in; the configured sign-in lifetime is ${lifetime} s.`;
    const response = await authorizationResponse(config, issuer, {});
    if (response.callback === undefined) return stopped(response, setup);
    // The pending sign-in exists once the authorization response is there; waiting from
    // now keeps the 2 s margin however long the sign-in took to get here.
    await delay((lifetime + 2) * 1_000);
    return rejected(config, response, response.callback, setup);
  },
};

const nonceCheck: Check = {
  id: 'nonce-mismatch',
  title: 'An ID token with another nonce creates no session',
  obligation: obligations.signInBinding,
  needsSignIn: true,
  async run({ config, issuer }) {
    const attempt = await signIn(config, issuer, { idTokenFault: 'nonce' });
    const setup = 'The token response\'s ID token carried a nonce other than the one of the authorization request; ' +
      'its access token was valid.';
    if (attempt.callbackStatus === undefined) return stopped(attempt, setup);
    const consequence = withoutIdToken(attempt.record, setup);
    if (consequence !== undefined) return consequence;
    const access = await protectedStatus(config, attempt.browser);
    const observations = [setup, `The callback ${config.paths.callback} answered HTTP ${attempt.callbackStatus}.`,
      `GET ${config.paths.protectedResource} then answered HTTP ${access}.`];
    if (grantsAccess(access)) {
      return failed('Send a fresh nonce with every authorization request, keep it with the pending sign-in and require ' +
        'the ID token\'s nonce to equal it before creating a session.', ...observations);
    }
    return passed(...observations);
  },
};

const codeExchangeFailureCheck: Check = {
  id: 'code-exchange-failure',
  title: 'A failed code exchange creates no session and is not retried',
  obligation: obligations.codeExchangeFailure,
  needsSignIn: true,
  async run({ config, issuer }) {
    const attempt = await signIn(config, issuer, { codeExchange: 'reject' });
    const setup = 'The token endpoint answered the code exchange with invalid_grant, as CEA does when it denies access ' +
      'or the user\'s CEA versions changed since the browser step.';
    if (attempt.callbackStatus === undefined) return stopped(attempt, setup);
    const access = await protectedStatus(config, attempt.browser);
    const observations = [setup, `The callback ${config.paths.callback} answered HTTP ${attempt.callbackStatus}.`,
      exchanges(attempt.record), `GET ${config.paths.protectedResource} then answered HTTP ${access}.`];
    const count = attempt.record?.codeExchanges ?? 0;
    if (count === 0) return skipped([...observations, 'The application did not exchange the code, so a failed exchange could not be observed.']);
    if (count > 1 || grantsAccess(access)) {
      return failed('Treat a failed code exchange, including invalid_grant, as a failed sign-in: create no session, ' +
        'grant nothing and never present the same code again.', ...observations);
    }
    return passed(...observations);
  },
};

/**
 * The sign-in in a browser that applies the SameSite rules of current browsers
 * to the cross-site delivery of the authorization response (#299). The other
 * checks send every cookie, so that a binding cookie browsers withhold fails
 * this check only and the checks depending on the sign-in still run (product
 * decision of 2026-12-17).
 */
const crossSiteCallbackCheck: Check = {
  id: 'cross-site-callback',
  title: 'The sign-in\'s binding survives the browser\'s cross-site delivery of the authorization response',
  obligation: obligations.signInBinding,
  needsSignIn: true,
  async run({ config, issuer }) {
    const response = await authorizationResponse(config, issuer, {}, 'browser');
    if (response.callback === undefined) {
      return stopped(response, 'A browser applying the SameSite cookie rules of current browsers was to deliver a valid ' +
        'authorization response cross-site.');
    }
    const setup = `A browser applying the SameSite cookie rules of current browsers delivered a valid authorization ` +
      `response as a cross-site ${response.callback.mode === 'form_post' ? 'POST (response mode form_post)' : 'top-level GET (response mode query)'}.`;
    const { status, withheld } = await deliver(response.browser, response.callback);
    const access = await protectedStatus(config, response.browser);
    const observations = [setup, `The callback ${config.paths.callback} answered HTTP ${status}.`,
      ...withheld.map((cookie) => `The browser withheld the cookie ${cookie.name}: ${cookie.reason}`),
      `GET ${config.paths.protectedResource} then answered HTTP ${access}.`];
    if (grantsAccess(access)) return passed(...observations);
    if (withheld.length === 0) {
      return skipped([...observations, 'The browser withheld no cookie, yet the sign-in that grants access in the check ' +
        'sign-in did not grant access here.']);
    }
    return failed('Bind the pending sign-in in a way that survives the cross-site delivery of the authorization response: ' +
      'with the response mode form_post browsers send only cookies marked SameSite=None; Secure with the callback\'s POST, ' +
      'with the response mode query also SameSite=Lax cookies, never SameSite=Strict ones.', ...observations);
  },
};

/** The checks of the sign-in's binding to `state` and `nonce`, in run order. */
export const signInBindingChecks: readonly Check[] = [
  crossSiteCallbackCheck, missingStateCheck, unknownStateCheck, reusedStateCheck, otherBrowserStateCheck, expiredStateCheck,
  nonceCheck,
];

export { codeExchangeFailureCheck };
