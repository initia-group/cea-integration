import { randomBytes } from 'node:crypto';
import { ApplicationStartError, startApplication } from './application-process.js';
import { checks, signInCheck } from './checks.js';
import type { CheckOutcome, Verdict } from './checks.js';
import type { ConformanceConfig } from './config.js';
import { contractVersion } from './contract.js';
import type { ClientType } from './contract.js';
import { createTestIssuer } from './test-issuer.js';

export const packageName = '@initia-group/cea-conformance';
export const packageVersion = '0.2.0';

export interface CheckResult extends CheckOutcome {
  readonly id: string;
  readonly title: string;
  /** Contract obligation identifier, for example `CEA-TOKEN-03`. */
  readonly obligation: string;
  readonly obligationTitle: string;
  /**
   * The contract section with the obligation's normative text: the URL of
   * the contract on the default branch of the public release mirror
   * `initia-group/cea-integration`, with the section anchor.
   */
  readonly contractSection: string;
  /** Heading of that section. */
  readonly contractSectionHeading: string;
}

/** The machine-readable result of one run. */
export interface ConformanceReport {
  readonly tool: { readonly name: string; readonly version: string };
  readonly contractVersion: string;
  readonly clientType: ClientType;
  readonly baseUrl: string;
  readonly verdict: 'passed' | 'failed';
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly summary: Readonly<Record<Verdict, number>>;
  readonly checks: readonly CheckResult[];
  /**
   * Why the run could not check the application: it did not start, another
   * process already answered at its readiness URL, or it exited during the run.
   */
  readonly error?: { readonly message: string; readonly applicationOutput: readonly string[] };
}

export interface RunOptions {
  readonly config: ConformanceConfig;
  /** Working directory of the start command, normally the configuration file's directory. */
  readonly directory: string;
  /** Further environment variables for the application; the issuer and client variables always win. */
  readonly environment?: Readonly<Record<string, string>>;
  readonly readinessTimeoutMs?: number;
}

const clientIdOfTest = 'app-cea-conformance';
/** How long a check that did not pass waits for the application's exit to show, so that a crash is not reported as a violation. */
const exitGraceMs = 500;
/** Hint of a check that failed because it could not talk to the application. */
const unreachableHint = 'Make sure the application keeps accepting requests at baseUrl during the whole run ' +
  'and answers each of them, then run the test again.';

/**
 * Starts the application against a fresh test issuer, runs every check that
 * applies to its client type and stops it again. Never contacts CEA.
 */
export async function runConformance(options: RunOptions): Promise<ConformanceReport> {
  const { config } = options;
  const startedAt = new Date().toISOString();
  const clientSecret = config.clientType === 'confidential' ? randomBytes(32).toString('base64url') : undefined;
  const issuer = await createTestIssuer({
    clientId: clientIdOfTest,
    clientType: config.clientType,
    redirectUri: new URL(config.paths.callback, config.baseUrl).href,
    ...(clientSecret === undefined ? {} : { clientSecret }),
  });
  const results: CheckResult[] = [];
  let error: ConformanceReport['error'];
  try {
    const application = await startApplication({
      command: config.startCommand,
      directory: options.directory,
      environment: {
        ...process.env,
        ...options.environment,
        [config.environment.issuer]: issuer.issuer,
        [config.environment.clientId]: issuer.clientId,
        ...(clientSecret === undefined ? {} : { [config.environment.clientSecret]: clientSecret }),
      },
      readinessUrl: new URL(config.paths.readiness, config.baseUrl).href,
      readinessTimeoutMs: options.readinessTimeoutMs ?? 60_000,
    });
    try {
      let signInWorks = true;
      for (const check of checks) {
        if (application.exit() !== undefined) break;
        let outcome: CheckOutcome;
        let gateOpened = false;
        if (!check.obligation.clientTypes.includes(config.clientType)) {
          outcome = { verdict: 'notApplicable', observations: [`Not applicable: ${check.obligation.id} applies to ` +
            `${check.obligation.clientTypes.join(' and ')} clients only, and this is a ${config.clientType} client.`] };
        } else if (check.needsSignIn && !signInWorks) {
          outcome = { verdict: 'skipped', observations: ['Skipped: a valid sign-in did not grant access (check sign-in).'] };
        } else {
          try {
            if (check === signInCheck) ({ outcome, signInWorks: gateOpened } = await signInCheck.attempt({ config, issuer }));
            else outcome = await check.run({ config, issuer });
          } catch (failure) {
            outcome = { verdict: 'failed', observations: [`The check could not talk to the application: ${
              failure instanceof Error ? failure.message : String(failure)}.`], hint: unreachableHint };
          }
        }
        // A check that did not pass may have met the application while it crashed; it says nothing about an obligation.
        if (outcome.verdict !== 'passed' && outcome.verdict !== 'notApplicable' &&
          await application.exitWithin(exitGraceMs) !== undefined) break;
        if (check === signInCheck) signInWorks = gateOpened;
        results.push({
          id: check.id,
          title: check.title,
          obligation: check.obligation.id,
          obligationTitle: check.obligation.title,
          contractSection: check.obligation.section,
          contractSectionHeading: check.obligation.sectionHeading,
          ...outcome,
        });
      }
      const exit = application.exit();
      if (exit !== undefined) {
        error = { message: `The application exited during the run (${exit}); the remaining checks did not run. ` +
          'Its last output lines show why.', applicationOutput: application.output() };
      }
    } finally {
      await application.stop();
    }
  } catch (failure) {
    if (!(failure instanceof ApplicationStartError)) throw failure;
    error = { message: failure.message, applicationOutput: failure.output };
  } finally {
    await issuer.close();
  }
  const count = (verdict: Verdict): number => results.filter((result) => result.verdict === verdict).length;
  return {
    tool: { name: packageName, version: packageVersion },
    contractVersion,
    clientType: config.clientType,
    baseUrl: config.baseUrl,
    // Not applicable checks neither pass nor fail the run; failed and skipped ones fail it.
    verdict: error === undefined && count('passed') > 0 && count('failed') + count('skipped') === 0 ? 'passed' : 'failed',
    startedAt,
    finishedAt: new Date().toISOString(),
    summary: { passed: count('passed'), failed: count('failed'), skipped: count('skipped'), notApplicable: count('notApplicable') },
    checks: results,
    ...(error === undefined ? {} : { error }),
  };
}

/** A short human-readable summary of a report. */
export function formatSummary(report: ConformanceReport): string {
  const lines = [
    `CEA conformance test ${report.tool.version} — integration contract ${report.contractVersion}, ` +
      `${report.clientType} client at ${report.baseUrl}`,
  ];
  if (report.error !== undefined) {
    lines.push(`ERROR ${report.error.message}`, ...report.error.applicationOutput.map((line) => `  | ${line}`));
  }
  for (const check of report.checks) {
    const label = check.verdict === 'notApplicable' ? 'N/A' : check.verdict.toUpperCase();
    lines.push(`${label.padEnd(7)} ${check.obligation.padEnd(14)} ${check.title}`);
    if (check.verdict === 'failed' || check.verdict === 'skipped') {
      lines.push(...check.observations.map((observation) => `        ${observation}`));
      if (check.hint !== undefined) lines.push(`        Hint: ${check.hint}`);
      lines.push(`        See ${check.contractSectionHeading}: ${check.contractSection}`);
    }
  }
  const { passed, failed, skipped, notApplicable } = report.summary;
  lines.push(`${report.verdict === 'passed' ? 'PASSED' : 'FAILED'}: ${passed} passed, ${failed} failed, ${skipped} skipped` +
    `${notApplicable > 0 ? `, ${notApplicable} not applicable` : ''}.`);
  return lines.join('\n');
}
