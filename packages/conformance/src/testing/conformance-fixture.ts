import { runConformance } from '../run.js';
import type { ConformanceReport } from '../run.js';
import type { ClientType } from '../contract.js';
import { fixtureConfig, fixtureDirectory } from './fixture-defects.js';
import type { FixtureDefect } from './fixture-defects.js';
import { fixturePort } from './fixture-port.js';

// Shared by the conformance test files (conformance-*.test.ts), which run the
// conformance test against a running relying party: a small fixture derived
// from the reference application, correct or with one deliberate defect. The
// files run in parallel; every run starts its own fixture process on its own
// fixture port (fixture-port.ts).

export async function runFixture(
  defect?: FixtureDefect, clientType: ClientType = 'confidential', responseMode: 'query' | 'form_post' = 'query',
  options: Readonly<Record<string, string>> = {},
): Promise<ConformanceReport> {
  const port = await fixturePort();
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

export const failedObligations = (report: ConformanceReport): string[] =>
  [...new Set(report.checks.filter((check) => check.verdict === 'failed').map((check) => check.obligation))];

export const skippedChecks = (report: ConformanceReport): string[] =>
  report.checks.filter((check) => check.verdict === 'skipped').map((check) => check.id);

/** Checks of the sign-in's binding to its `state` and `nonce` (contract, "Sign-in"). */
export const bindingChecks = [
  ['cross-site-callback', 'CEA-SIGNIN-03'],
  ['state-missing', 'CEA-SIGNIN-03'],
  ['state-unknown', 'CEA-SIGNIN-03'],
  ['state-reused', 'CEA-SIGNIN-03'],
  ['state-other-browser', 'CEA-SIGNIN-03'],
  ['state-expired', 'CEA-SIGNIN-03'],
  ['nonce-mismatch', 'CEA-SIGNIN-03'],
];

/** Checks of algorithm confusion, token type and ID-token validation (contract, "Tokens and claims"). */
export const tokenValidationChecks = [
  ['token-unsigned', 'CEA-TOKEN-01'],
  ['token-hmac-public-key', 'CEA-TOKEN-01'],
  ['token-type', 'CEA-TOKEN-05'],
  ['id-token-signature', 'CEA-TOKEN-06'],
  ['id-token-issuer', 'CEA-TOKEN-06'],
  ['id-token-audience', 'CEA-TOKEN-06'],
  ['id-token-unsigned', 'CEA-TOKEN-06'],
  ['id-token-hmac-public-key', 'CEA-TOKEN-06'],
];

/** Checks of the back-channel logout: endpoint, logout token, boundaries, replay and races (contract, "Back-channel logout"). */
export const backChannelLogoutChecks = [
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
