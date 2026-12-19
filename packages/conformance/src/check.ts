import type { ConformanceConfig } from './config.js';
import type { Obligation } from './contract.js';
import type { TestIssuer } from './test-issuer.js';

/**
 * `notApplicable` marks a check whose obligation does not apply to the
 * client profile, or whose behavior cannot occur as a consequence of another
 * check's failure (an ID-token check after a sign-in without `openid`, #295);
 * it neither passes nor fails the run.
 */
export type Verdict = 'passed' | 'failed' | 'skipped' | 'notApplicable';

export interface CheckOutcome {
  readonly verdict: Verdict;
  /** What the test observed, in plain sentences. */
  readonly observations: readonly string[];
  /** How to fix a failure. */
  readonly hint?: string;
}

export interface CheckContext {
  readonly config: ConformanceConfig;
  readonly issuer: TestIssuer;
}

/** One check; it maps to exactly one obligation of the integration contract. */
export interface Check {
  readonly id: string;
  readonly title: string;
  readonly obligation: Obligation;
  /** Checks that need a working sign-in are skipped when the sign-in check's sign-in did not grant access. */
  readonly needsSignIn: boolean;
  run(context: CheckContext): Promise<CheckOutcome>;
}

/**
 * The sign-in check, which decides whether the checks that need a sign-in run.
 * Besides its outcome it tells whether its sign-in granted access: a sign-in
 * without `openid` fails the check but grants access, so the other checks
 * still run and those of the ID token report themselves as its consequence (#295).
 */
export interface SignInGate extends Check {
  readonly needsSignIn: false;
  attempt(context: CheckContext): Promise<{ readonly outcome: CheckOutcome; readonly signInWorks: boolean }>;
}

export const passed = (...observations: string[]): CheckOutcome => ({ verdict: 'passed', observations });
/** The check could not observe the behavior it checks; the run does not pass. A hint says how to make it observable. */
export const skipped = (observations: readonly string[], hint?: string): CheckOutcome =>
  ({ verdict: 'skipped', observations, ...(hint === undefined ? {} : { hint }) });
export const notApplicable = (...observations: string[]): CheckOutcome => ({ verdict: 'notApplicable', observations });
export const failed = (hint: string, ...observations: string[]): CheckOutcome => ({ verdict: 'failed', observations, hint });
