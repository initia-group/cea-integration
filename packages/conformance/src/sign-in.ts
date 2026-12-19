import { setTimeout as delay } from 'node:timers/promises';
import { notApplicable, skipped } from './check.js';
import type { CheckOutcome } from './check.js';
import type { ConformanceConfig } from './config.js';
import { requestsOpenId } from './contract.js';
import type { AuthorizationPlan, SignInRecord, TestIssuer } from './test-issuer.js';
import { Browser } from './browser.js';
import type { CookieRules, WithheldCookie } from './browser.js';
import { formPostResponse } from './form-post.js';

/** A sign-in driven like a browser: application → authorization endpoint → callback. */
export interface SignInAttempt {
  readonly browser: Browser;
  /** The issuer's record of the authorization request, once the browser reached it. */
  readonly record: SignInRecord | undefined;
  /** HTTP status of the application's callback, once the browser reached it. */
  readonly callbackStatus: number | undefined;
  /** Why the flow stopped before the application's callback. */
  readonly failure: string | undefined;
}

/**
 * An authorization response on its way to the application's callback: the
 * callback URL, the response's parameters, and how the browser delivers them:
 * in the query of the redirect's GET (response mode `query`) or as the form
 * post of the response mode `form_post` (#294) to the URL as it is.
 */
export interface Callback {
  /** The callback URL; in the mode `query` without a query, whose parameters, all of them, are in `parameters`. */
  readonly url: URL;
  readonly parameters: URLSearchParams;
  readonly mode: 'query' | 'form_post';
}

/** A sign-in stopped at the authorization response, before the browser delivered it to the callback. */
export interface AuthorizationResponse {
  readonly browser: Browser;
  readonly record: SignInRecord | undefined;
  /** The authorization response to the application's callback. */
  readonly callback: Callback | undefined;
  readonly failure: string | undefined;
}

const location = (response: Response, base: string): URL | undefined => {
  const value = response.headers.get('location');
  return value === null ? undefined : new URL(value, base);
};

/**
 * Starts a sign-in in a fresh browser under the given issuer plan and follows
 * it up to the authorization response, without delivering that to the
 * callback. The plan answers exactly this sign-in. The browser sends every
 * cookie of the application unless told to apply the browsers' SameSite rules,
 * which only the check cross-site-callback does (#299).
 */
export async function authorizationResponse(
  config: ConformanceConfig, issuer: TestIssuer, plan: AuthorizationPlan, cookieRules: CookieRules = 'all',
): Promise<AuthorizationResponse> {
  const browser = new Browser(config.baseUrl, cookieRules);
  const result = (fields: Partial<Omit<AuthorizationResponse, 'browser'>>): AuthorizationResponse =>
    ({ browser, record: undefined, callback: undefined, failure: undefined, ...fields });
  const authorizationEndpoint = `${issuer.issuer}/protocol/openid-connect/auth`;

  // Same-origin redirects (for example a sign-in page) are followed, a few at most.
  let next = new URL(config.paths.signIn, config.baseUrl);
  for (let hops = 0; next.origin === config.baseUrl && hops < 5; hops++) {
    const { response } = await browser.request(next.href);
    const target = location(response, next.href);
    if (response.status < 300 || response.status > 399 || target === undefined) {
      return result({ failure: `GET ${next.pathname} answered HTTP ${response.status} instead of redirecting to the authorization endpoint.` });
    }
    next = target;
  }
  if (`${next.origin}${next.pathname}` !== authorizationEndpoint) {
    return result({ failure: `The sign-in redirected to ${next.origin}${next.pathname}, not to the discovered authorization endpoint.` });
  }

  const before = issuer.signIns.length;
  issuer.planAuthorization(plan);
  const authorization = await browser.page(next.href);
  const record = issuer.signIns[before];
  const callback = authorizationCallback(authorization.response, authorization.html, next.href);
  if (record === undefined || callback === undefined) {
    return result({ failure: `The authorization endpoint refused the request with HTTP ${authorization.response.status} ` +
      '(unknown client_id or a redirect_uri other than the configured callback).' });
  }
  if (callback.url.origin !== config.baseUrl || callback.url.pathname !== config.paths.callback) {
    return result({ record, failure: `The authorization response went to ${callback.url.origin}${callback.url.pathname}, not to the callback.` });
  }
  return result({ record, callback });
}

/** The outcome of a check whose sign-in stopped before the application's callback. */
export const stopped = (attempt: SignInAttempt | AuthorizationResponse, setup: string): CheckOutcome =>
  skipped([setup, attempt.failure ?? 'The sign-in did not reach the callback.']);

/** The authorization endpoint's answer as a callback: a redirect, or the page of the response mode `form_post`. */
function authorizationCallback(response: Response, html: string, base: string): Callback | undefined {
  const redirect = location(response, base);
  if (redirect !== undefined) {
    const parameters = new URLSearchParams(redirect.searchParams);
    redirect.search = '';
    return { url: redirect, parameters, mode: 'query' };
  }
  const form = response.status === 200 ? formPostResponse(html, base) : undefined;
  return form === undefined ? undefined : { url: form.action, parameters: form.parameters, mode: 'form_post' };
}

/** A copy of the callback with its parameters altered, delivered in the same mode. */
export function altered(callback: Callback, alter: (parameters: URLSearchParams) => void): Callback {
  const parameters = new URLSearchParams(callback.parameters);
  alter(parameters);
  return { ...callback, parameters };
}

/**
 * The outcome of an ID-token check whose sign-in lacked the scope `openid`:
 * CEA issues no ID token then, so the check cannot apply; the sign-in check
 * reports the cause under CEA-SIGNIN-01. Undefined for an OpenID sign-in.
 */
export const withoutIdToken = (record: SignInRecord | undefined, setup: string): CheckOutcome | undefined =>
  record === undefined || requestsOpenId(record.authorizationParameters) ? undefined
    : notApplicable(setup, 'Not applicable, consequence of CEA-SIGNIN-01 (check sign-in).', withoutOpenId(record));

/** Why a sign-in without the scope `openid` carried no ID token; shared by the sign-in check and its consequences. */
export const withoutOpenId = (record: SignInRecord): string =>
  `The authorization request ${JSON.stringify(record.authorizationParameters)} was sent without the scope openid, ` +
  'so the token response carried no ID token, as CEA\'s Keycloak answers.';

/** The callback's answer to an authorization response, and the cookies the browser withheld from it. */
export interface Delivery {
  readonly status: number;
  readonly withheld: readonly WithheldCookie[];
}

/**
 * Delivers an authorization response, possibly altered, to the callback in the
 * given browser; returns the callback's status and the withheld cookies. The delivery is a cross-site request
 * (#299): CEA's identity provider and an integrated application are on
 * different sites, whatever hosts the test issuer and the application use
 * during the run.
 */
export async function deliver(browser: Browser, callback: Callback): Promise<Delivery> {
  const target = new URL(callback.url);
  if (callback.mode === 'query') target.search = callback.parameters.toString();
  const { response, withheld } = await browser.request(target.href,
    callback.mode === 'form_post' ? { form: callback.parameters, site: 'cross-site' } : { site: 'cross-site' });
  return { status: response.status, withheld };
}

/**
 * Starts a sign-in in a fresh browser under the given issuer plan and follows
 * it to the application's callback. The plan answers exactly this sign-in.
 */
export async function signIn(config: ConformanceConfig, issuer: TestIssuer, plan: AuthorizationPlan): Promise<SignInAttempt> {
  const { browser, record, callback, failure } = await authorizationResponse(config, issuer, plan);
  if (callback === undefined) return { browser, record, callbackStatus: undefined, failure };
  return { browser, record, callbackStatus: (await deliver(browser, callback)).status, failure: undefined };
}

/** Status of the protected resource for the browser's session. */
export async function protectedStatus(config: ConformanceConfig, browser: Browser): Promise<number> {
  return (await browser.request(new URL(config.paths.protectedResource, config.baseUrl).href)).response.status;
}

export const grantsAccess = (status: number): boolean => status >= 200 && status <= 299;

/** How long after an access token's `exp` the checks count it as expired at the application. */
const expiryMarginMs = 1_000;

/**
 * Waits until the latest access token the issuer issued to the sign-in has
 * expired. The checks measure from the token's `exp`, not from the start of
 * the sign-in, so that a slow sign-in or a refresh before the expiry does not
 * cut the wait short (#312).
 */
export async function untilAccessTokenExpired(record: SignInRecord | undefined): Promise<void> {
  const expiry = record?.accessTokenExpiries.at(-1);
  if (expiry !== undefined) await delay(Math.max(0, expiry * 1_000 + expiryMarginMs - Date.now()));
}
