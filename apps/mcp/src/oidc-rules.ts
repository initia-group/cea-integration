import { explain } from './cea-api.js';
import { parseUrl } from './url.js';

// The OIDC configuration rules of the integration contract (CEA-CFG-01 to
// CEA-CFG-04) and the application ID format, checked locally so that every
// problem is reported at once. CEA checks the same rules again on submission;
// their codes are CEA's business codes.

export type OidcConfiguration = {
  readonly clientType: 'confidential' | 'public';
  readonly redirectUris: readonly string[];
  readonly postLogoutRedirectUris?: readonly string[] | undefined;
  readonly backChannelLogoutUrl?: string | undefined;
  readonly webOrigins?: readonly string[] | undefined;
  readonly startUrl?: string | undefined;
};

export type ValidationProblem = {
  /** Path of the offending input, for example `oidcConfiguration.redirectUris[1]`. */
  readonly field: string;
  readonly code: string;
  readonly message: string;
  readonly obligation?: string;
};

const applicationIdPattern = /^(?=.{3,40}$)[a-z](?:-?[a-z0-9])*$/;

function parseWebUrl(value: string): URL | undefined {
  if (!/^https?:\/\/[^/?#]+/i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return parseUrl(value) ?? undefined;
}

function isHttpLoopback(value: string, url: URL): boolean {
  return url.protocol === 'http:' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(?:[/?#]|$)/i.test(value);
}

function isBrowserRedirect(value: string): boolean {
  const url = parseWebUrl(value);
  return url !== undefined && !/[#*]/.test(value) && (url.protocol === 'https:' || isHttpLoopback(value, url));
}

function isDnsHostname(hostname: string): boolean {
  const name = hostname.replace(/\.$/, '');
  return name.length <= 253 && !/^\d+\.\d+\.\d+\.\d+$/.test(name) &&
    name.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function isBackChannelLogoutUrl(value: string, allowLoopback: boolean): boolean {
  const url = parseWebUrl(value);
  return url !== undefined && !value.includes('#') && !/^https?:\/\/[^/?#]*@/i.test(value) &&
    ((url.protocol === 'https:' && isDnsHostname(url.hostname)) || (allowLoopback && isHttpLoopback(value, url)));
}

// Mirrors the loopback rule of CEA's domain, as does the management UI's OIDC
// form; the standalone MCP package cannot import the domain. Change all three
// together and keep the loopback cases in their tests identical.
const loopbackHostnames = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Only a confidential client whose redirect URIs are all loopback may omit the back-channel logout URL (decision 2026-12-21, #373). */
function isLoopbackOnly(redirectUris: readonly string[]): boolean {
  return redirectUris.length > 0 && redirectUris.every((uri) => loopbackHostnames.has(parseWebUrl(uri)?.hostname ?? ''));
}

function isWebOrigin(value: string): boolean {
  return /^https?:\/\/[^/?#@*]+$/i.test(value) && parseWebUrl(value) !== undefined;
}

const blank = (value: string | undefined) => value === undefined || value.trim() === '';

function problem(field: string, code: string, obligation?: string): ValidationProblem {
  return { field, code, message: explain(code) ?? code, ...(obligation === undefined ? {} : { obligation }) };
}

/**
 * Validates the application ID, name and OIDC configuration and returns
 * every problem. The production pilot accepts only `https` back-channel
 * logout URLs; for a local CEA (`allowLoopbackBackChannelLogout`), which in
 * development mode may accept loopback ones, CEA decides on submission.
 */
export function validateApplicationInput(input: {
  readonly applicationId?: string | undefined;
  readonly name?: string | undefined;
  readonly oidcConfiguration: OidcConfiguration;
}, options: { readonly allowLoopbackBackChannelLogout: boolean }): ValidationProblem[] {
  const problems: ValidationProblem[] = [];
  if (input.applicationId !== undefined && !applicationIdPattern.test(input.applicationId)) {
    problems.push(problem('applicationId', 'applicationIdInvalid'));
  }
  if (input.name !== undefined && input.name.trim() === '') problems.push(problem('name', 'applicationNameRequired'));

  const configuration = input.oidcConfiguration;
  const field = (name: string) => `oidcConfiguration.${name}`;
  if (configuration.redirectUris.length === 0) problems.push(problem(field('redirectUris'), 'oidcRedirectUrisInvalid', 'CEA-CFG-02'));
  configuration.redirectUris.forEach((uri, index) => {
    if (!isBrowserRedirect(uri)) problems.push(problem(field(`redirectUris[${index}]`), 'oidcRedirectUrisInvalid', 'CEA-CFG-02'));
  });
  (configuration.postLogoutRedirectUris ?? []).forEach((uri, index) => {
    if (!isBrowserRedirect(uri)) problems.push(problem(field(`postLogoutRedirectUris[${index}]`), 'oidcPostLogoutRedirectUrisInvalid', 'CEA-CFG-02'));
  });
  if (!blank(configuration.startUrl) && !isBrowserRedirect(configuration.startUrl ?? '')) {
    problems.push(problem(field('startUrl'), 'oidcStartUrlInvalid', 'CEA-CFG-02'));
  }
  const webOrigins = configuration.webOrigins ?? [];
  if (configuration.clientType === 'confidential') {
    if (webOrigins.length > 0) problems.push(problem(field('webOrigins'), 'oidcWebOriginsForbidden', 'CEA-CFG-04'));
    if (blank(configuration.backChannelLogoutUrl)) {
      if (!isLoopbackOnly(configuration.redirectUris)) problems.push(problem(field('backChannelLogoutUrl'), 'oidcBackChannelLogoutUrlRequired', 'CEA-CFG-03'));
    } else if (!isBackChannelLogoutUrl(configuration.backChannelLogoutUrl ?? '', options.allowLoopbackBackChannelLogout)) {
      problems.push(problem(field('backChannelLogoutUrl'), 'oidcBackChannelLogoutUrlInvalid', 'CEA-CFG-03'));
    }
  } else {
    if (!blank(configuration.backChannelLogoutUrl)) {
      problems.push(problem(field('backChannelLogoutUrl'), 'oidcBackChannelLogoutUrlForbidden', 'CEA-CFG-03'));
    }
    webOrigins.forEach((origin, index) => {
      if (!isWebOrigin(origin)) problems.push(problem(field(`webOrigins[${index}]`), 'oidcWebOriginsInvalid', 'CEA-CFG-04'));
    });
  }
  return problems;
}

/** Warnings that do not block submission: the recommendations of step 1. */
export function recommendationsFor(configuration: OidcConfiguration): string[] {
  const warnings: string[] = [];
  if (configuration.clientType === 'public') {
    warnings.push('A public client receives no back-channel logout: access ends only when its current access token expires (up to 5 minutes on the production pilot). Prefer a confidential client when the application has a backend (CEA-CFG-01).');
  }
  const uris = configuration.redirectUris;
  if (!uris.some((uri) => /^http:\/\/(localhost|127\.0\.0\.1)[:/]/i.test(uri))) {
    warnings.push('No localhost redirect URI: add one such as http://localhost:3000/auth/callback to sign in during local development after approval.');
  }
  if (!uris.some((uri) => /^https:\/\//i.test(uri))) {
    warnings.push('No https redirect URI: add the production callback URI as well.');
  }
  return warnings;
}
