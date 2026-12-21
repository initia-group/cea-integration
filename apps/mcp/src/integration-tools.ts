import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  ConformanceConfigError, configFileName, defaultEnvironmentNames, formatSummary, loadConformanceConfig,
  maximumSignInLifetimeSeconds, parseConformanceConfig, runConformance, type ConformanceReport,
} from '@initia-group/cea-conformance';
import * as z from 'zod';
import { applicationAccess, type ApplicationData } from './application-tools.js';
import type { CeaApi } from './cea-api.js';
import {
  defaultEnvironmentFile, environmentFilePath, hasValue, readEnvironmentFile, requireEnvironmentFileInProject, variableValues, writeVariables,
} from './environment-file.js';
import { CeaMcpError } from './errors.js';
import { ensureIgnored, isTracked } from './git-ignore.js';
import { projectLinkFileName, readProjectLink, resolveProjectDirectory, writeProjectLink } from './project-link.js';
import { withProgress } from './progress.js';
import { secretForms, withoutSecrets } from './secret-scrubbing.js';
import type { Settings } from './settings.js';
import type { RegisterTool } from './tool-result.js';

const projectDirectory = z.string().optional()
  .describe(`Absolute project directory holding ${projectLinkFileName}; defaults to the directory the MCP server runs in`);
const environmentFile = z.string().optional()
  .describe('Environment file of the project, relative to the project root; default .env. Pass another only if the project already uses it.');
const variableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const environment = z.object({ issuer: variableName.optional(), clientId: variableName.optional(), clientSecret: variableName.optional() })
  .describe(`Names of the variables the application reads; default ${defaultEnvironmentNames.issuer}, ${defaultEnvironmentNames.clientId} and ${defaultEnvironmentNames.clientSecret}`);
type EnvironmentNames = { issuer: string; clientId: string; clientSecret: string };

const path = z.string().describe('Absolute path such as /auth/callback');
const conformanceConfiguration = z.object({
  clientType: z.enum(['confidential', 'public']),
  startCommand: z.string().describe('Shell command that starts the application in the foreground, run in the project root'),
  baseUrl: z.string().describe('Origin the application listens on, for example http://localhost:3000'),
  paths: z.object({
    readiness: path.describe('Answers 2xx once the application accepts requests'),
    signIn: path.describe('GET starts a sign-in and redirects to the authorization endpoint'),
    callback: path,
    protectedResource: path.describe('GET answers 2xx only within a signed-in session'),
    signOut: path.optional().describe('No longer used; accepted so that configurations of earlier versions stay valid'),
    backChannelLogout: path.optional().describe('Confidential clients only'),
  }),
  environment: environment.optional(),
  signInLifetimeSeconds: z.number().int().positive().optional()
    .describe('How long a started sign-in can complete, in seconds, as the start command configures the application; ' +
      `at most ${maximumSignInLifetimeSeconds} lets the test check an expired state`),
}).describe(`Written to ${configFileName} in the project root`);

const nameOfStatus = { IN_REVIEW: 'In Review', APPROVED: 'Approved', CHANGES_REQUIRED: 'Changes Required', REJECTED: 'Rejected' } as const;

/** Step 2 requires Approved, Enabled and technical activation Active (decided 2026-12-16). */
function requireReady(application: ApplicationData): void {
  const missing: string[] = [];
  const reasons: string[] = [];
  if (application.isArchived) {
    missing.push('notArchived');
    reasons.push('The application is archived; its owner can restore it in the CEA management UI.');
  }
  switch (application.reviewStatus) {
    case 'APPROVED':
      break;
    case 'IN_REVIEW':
      missing.push('approved');
      reasons.push('The application is In Review: a platform administrator decides manually and CEA e-mails the owner the decision. Start step 2 again after approval.');
      break;
    case 'CHANGES_REQUIRED':
      missing.push('approved');
      reasons.push(`CEA requires changes: ${application.reviewReason ?? 'see the review reason'}. Edit and resubmit the application (status prompt).`);
      break;
    case 'REJECTED':
      missing.push('approved');
      reasons.push(`The application was rejected${application.reviewReason === null ? '' : ` (${application.reviewReason})`}. Rejection is final; submit a new application with another ID.`);
      break;
  }
  if (application.availability === 'DISABLED') {
    missing.push('enabled');
    reasons.push(`A platform administrator disabled the application${application.availabilityReason === null ? '' : `: ${application.availabilityReason}`}. Nobody can sign in until it is enabled again.`);
  }
  if (application.technicalStatus !== 'ACTIVE') {
    missing.push('active');
    reasons.push(application.technicalStatus === 'PROVISIONING_FAILED'
      ? `Provisioning of the OIDC client failed (${application.provisioningErrorCode ?? 'no error code'}); a platform administrator has to retry it.`
      : application.reviewStatus === 'APPROVED'
        ? 'CEA is still setting up the OIDC client (technical activation is not Active yet). Try again in a few minutes.'
        : 'The OIDC client is set up only after approval (technical activation is not Active).');
  }
  if (missing.length === 0) return;
  throw new CeaMcpError('preconditionsNotMet',
    `Step 2 needs the application Approved, Enabled and technically Active. ${reasons.join(' ')}`, {
      missing,
      reviewStatus: application.reviewStatus,
      ...(application.reviewReason === null ? {} : { reviewReason: application.reviewReason }),
      availability: application.availability,
      ...(application.availabilityReason === null ? {} : { availabilityReason: application.availabilityReason }),
      technicalActivation: application.technicalStatus,
      ...(application.provisioningErrorCode === null ? {} : { provisioningErrorCode: application.provisioningErrorCode }),
    });
}

/** Variable names: the argument, else those of the project's conformance configuration, else the defaults. */
async function environmentNames(directory: string, argument: z.infer<typeof environment> | undefined): Promise<EnvironmentNames> {
  const configured: Partial<Record<keyof EnvironmentNames, unknown>> = await readFile(join(directory, configFileName), 'utf8')
    .then((text) => (JSON.parse(text) as { environment?: Partial<Record<keyof EnvironmentNames, unknown>> }).environment ?? {})
    .catch(() => ({}));
  const pick = (role: keyof EnvironmentNames): string => {
    const name = argument?.[role] ?? configured[role];
    return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : defaultEnvironmentNames[role];
  };
  return { issuer: pick('issuer'), clientId: pick('clientId'), clientSecret: pick('clientSecret') };
}

export function realSignInGuidance(ceaBaseUrl: string): string {
  return `Optionally try a real sign-in against CEA at ${ceaBaseUrl}: start the application locally with the values of the environment file (issuer, client ID and client secret of the approved application), open it at a http://localhost URL whose callback is a registered redirect URI and sign in with a CEA account. ` +
    'CEA decides on that sign-in as for any end user: depending on the application\'s registration policy the account confirms its registration at the first sign-in (Open) or needs an invitation (Invitation only), which the owner manages in the CEA management UI. ' +
    'CEA cannot deliver back-channel logouts to a locally running application; the conformance test covers logout behavior instead.';
}

/** Step 2 tools: place the client secret and run the conformance test. */
export function registerIntegrationTools(
  context: { readonly api: CeaApi; readonly settings: Settings; readonly register: RegisterTool },
): void {
  const { api, settings, register } = context;
  const { linkedApplicationId, readApplication } = applicationAccess(api, settings);

  register('prepare_integration', {
    title: 'Prepare the CEA integration (step 2)',
    description:
      'Starts step 2 for the project\'s application: checks that it is Approved, Enabled and technically Active (otherwise names what is missing and the review reason), ' +
      'makes sure Git ignores the environment file (adds it to .gitignore if needed), generates the client secret and writes issuer, client ID and client secret into the environment file. ' +
      'The secret goes straight from CEA into the file and never appears in the result. For a confidential client every generation needs confirmRotation: true, also the first one and also without a secret in the environment file: ' +
      'CEA keeps no secrets and cannot tell whether one is already in use elsewhere, and a generated secret replaces it, so a secret in use elsewhere stops working at once and must be replaced in every environment that uses it. ' +
      'Without confirmRotation: true the tool answers rotationConfirmationRequired and generates nothing; ask the developer before confirming. Public clients need no confirmation.',
    inputSchema: z.object({
      applicationId: z.string().optional().describe(`Application ID; defaults to the one in ${projectLinkFileName}`),
      projectDirectory,
      environmentFile,
      environment: environment.optional(),
      confirmRotation: z.boolean().optional()
        .describe('Set only after the developer explicitly confirmed generating a client secret, which stops any secret of the application in use elsewhere immediately'),
    }),
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (input) => {
    const directory = await resolveProjectDirectory(input.projectDirectory, settings.projectDirectory);
    const file = environmentFilePath(input.environmentFile);
    const filePath = join(directory, file);
    const id = await linkedApplicationId(input.applicationId, input.projectDirectory);
    const application = await readApplication(id);
    requireReady(application);
    const confidential = application.oidcConfiguration?.clientType !== 'PUBLIC';
    if (application.oidcIssuer === null) throw new CeaMcpError('ceaUnavailable', 'CEA did not name the issuer of the application.');
    const names = await environmentNames(directory, input.environment);

    await requireEnvironmentFileInProject(directory, file);
    if (await isTracked(directory, file)) {
      throw new CeaMcpError('environmentFileTracked',
        `Git already tracks ${file}, so ignoring it would not keep the secret out of the repository. Remove it from the index (git rm --cached ${file}), commit, and try again, or choose another environment file.`,
        { environmentFile: filePath });
    }
    const current = await readEnvironmentFile(filePath);
    const existingSecret = confidential && hasValue(current, names.clientSecret);
    // Product decision of 2026-12-18 (#305): CEA keeps no secrets, so the tool
    // cannot know whether a secret is in use elsewhere; every generation for a
    // confidential client needs the developer's confirmation.
    if (confidential && input.confirmRotation !== true) {
      throw new CeaMcpError('rotationConfirmationRequired',
        `${existingSecret ? `${file} already holds a client secret in ${names.clientSecret}. ` : ''}` +
        'Generating a client secret rotates the application\'s secret: CEA keeps no secrets and cannot tell whether one is already in use elsewhere, for example in another project or a deployed environment. ' +
        'A secret already in use elsewhere stops working at once and must be replaced in every environment that uses it. ' +
        'Ask the developer; only after explicit confirmation call prepare_integration again with confirmRotation: true. Nothing was changed.',
        { environmentFile: filePath, variable: names.clientSecret });
    }
    await mkdir(dirname(filePath), { recursive: true });
    const gitignore = await ensureIgnored(directory, file);

    const values: Record<string, string> = { [names.issuer]: application.oidcIssuer, [names.clientId]: application.oidcClientId };
    if (confidential) {
      const unknownOutcome = () => new CeaMcpError('secretOutcomeUnknown',
        'The answer to the client secret request was lost, so it is unknown whether CEA generated a new secret. The request was not retried, and ' +
        `${file} is unchanged. If CEA did generate one, the previous secret has stopped working. Tell the developer; generate a new secret only on their request (with confirmRotation: true).`,
        { environmentFile: filePath });
      const data = await api.request<{ generateClientSecret?: unknown }>(
        'mutation Secret($input: GenerateClientSecretInput!) { generateClientSecret(input: $input) }', { input: { id } }, { unknownOutcome });
      const secret = data.generateClientSecret;
      if (typeof secret !== 'string' || secret === '') throw unknownOutcome();
      values[names.clientSecret] = secret;
    }
    try {
      await writeVariables(filePath, current, values);
    } catch {
      throw new CeaMcpError('secretNotSaved',
        `CEA generated a new client secret, but ${file} could not be written, so the secret is lost and the previous one no longer works. ` +
        'Fix the file permissions, then generate a new secret on the developer\'s request with confirmRotation: true.', { environmentFile: filePath });
    }
    // Recorded so that run_conformance_test finds the secret to redact under
    // whatever file and variable name this run used.
    const link = await readProjectLink(directory).catch(() => undefined);
    const secretVariable = confidential ? names.clientSecret : link?.secretVariable;
    if (link !== undefined && link.applicationId === id && (link.environmentFile !== file || link.secretVariable !== secretVariable)) {
      await writeProjectLink(directory, { ...link, environmentFile: file, ...(secretVariable === undefined ? {} : { secretVariable }) });
    }

    return {
      application: { id, clientId: application.oidcClientId, clientType: confidential ? 'confidential' : 'public', issuer: application.oidcIssuer },
      environmentFile: {
        path: filePath,
        variables: confidential ? names : { issuer: names.issuer, clientId: names.clientId },
        secret: confidential ? (existingSecret ? 'rotated' : 'generated') : 'notApplicable',
      },
      gitignore,
      nextSteps: [
        ...(confidential
          ? [`${existingSecret ? 'The previous secret' : 'Any secret of this application generated before'} stopped working immediately: update ${names.clientSecret} in every environment that used it.`]
          : []),
        `The application reads ${Object.values(confidential ? names : { issuer: names.issuer, clientId: names.clientId }).join(', ')} from its environment; variables already set in the process environment must win over the file, as the conformance test sets its own values.`,
        `Implement the obligations of a ${confidential ? 'confidential' : 'public'} client (resource cea://obligations/${confidential ? 'confidential' : 'public'}), then run run_conformance_test until it passes.`,
      ],
    };
  });

  register('run_conformance_test', {
    title: 'Run the CEA conformance test',
    description:
      `Starts the project's application against a built-in test issuer, runs every check of the CEA integration contract for its client type, stops the application and returns the report. ` +
      `Needs no CEA account and contacts no CEA. Reads ${configFileName} in the project root; pass configuration to create or replace it. A run takes a few minutes. ` +
      `The report never shows the client secret of the environment file prepare_integration wrote (recorded in ${projectLinkFileName}), of environmentFile or of ${defaultEnvironmentFile}.`,
    inputSchema: z.object({ projectDirectory, environmentFile, configuration: conformanceConfiguration.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (input, context) => {
    const directory = await resolveProjectDirectory(input.projectDirectory, settings.projectDirectory);
    const configPath = join(directory, configFileName);
    const argumentFile = input.environmentFile === undefined ? undefined : environmentFilePath(input.environmentFile);
    const exists = await readFile(configPath).then(() => true, () => false);
    let status: 'created' | 'updated' | 'existing' = 'existing';
    if (input.configuration !== undefined) {
      try {
        parseConformanceConfig(input.configuration);
      } catch (error) {
        if (error instanceof ConformanceConfigError) throw new CeaMcpError('validationFailed', `Invalid conformance configuration: ${error.message}`);
        throw error;
      }
      await writeFile(configPath, `${JSON.stringify(input.configuration, null, 2)}\n`);
      status = exists ? 'updated' : 'created';
    } else if (!exists) {
      throw new CeaMcpError('conformanceConfigurationMissing',
        `${configFileName} is missing in ${directory}. Pass configuration: clientType, startCommand (starts the application in the foreground), baseUrl (its local origin) ` +
        'and paths readiness, signIn, callback, protectedResource and, for a confidential client, backChannelLogout.');
    }
    let loaded: Awaited<ReturnType<typeof loadConformanceConfig>>;
    try {
      loaded = await loadConformanceConfig(configPath);
    } catch (error) {
      if (error instanceof ConformanceConfigError) throw new CeaMcpError('validationFailed', `Invalid conformance configuration: ${error.message}`);
      throw error;
    }
    const secrets = await environmentSecrets(directory, argumentFile, loaded.config.environment);
    const report = await withProgress(context, settings.progressIntervalMs,
      (seconds) => `Running the conformance test (${seconds} s)`, () => runConformance(loaded));
    return withoutSecrets({
      configurationFile: { path: configPath, status },
      verdict: report.verdict,
      summary: formatSummary(report),
      report,
      nextSteps: nextStepsOf(report, settings.ceaBaseUrl),
    }, secrets);
  });
}

/**
 * Every form of the client secrets the project's environment files hold: the
 * file of the argument, the one prepare_integration recorded in the project
 * link and the default file, each read for the variable the link records,
 * the one of the conformance configuration and the default name, taking any
 * non-empty assignment. The application's output in the report could echo
 * any of them; they never reach the assistant.
 */
async function environmentSecrets(
  directory: string, argument: string | undefined, configured: Readonly<Record<'clientId' | 'clientSecret', string>>,
): Promise<string[]> {
  const link = await readProjectLink(directory).catch(() => undefined);
  const files = new Set([argument, link?.environmentFile, defaultEnvironmentFile].flatMap((file) => {
    if (file === undefined) return [];
    try {
      return [environmentFilePath(file)];
    } catch {
      return [];
    }
  }));
  const secretNames = new Set([link?.secretVariable, configured.clientSecret, defaultEnvironmentNames.clientSecret]
    .filter((name): name is string => name !== undefined));
  const clientIdNames = new Set([configured.clientId, defaultEnvironmentNames.clientId]);
  const texts = await Promise.all([...files].map((file) => readEnvironmentFile(join(directory, file)).catch(() => undefined)));
  const values = (names: ReadonlySet<string>) => texts.flatMap((text) => [...names].flatMap((name) => variableValues(text, name)));
  const clientIds = [...values(clientIdNames), ...(link === undefined ? [] : [`app-${link.applicationId}`])];
  return secretForms(values(secretNames), clientIds);
}

function nextStepsOf(report: ConformanceReport, ceaBaseUrl: string): string[] {
  if (report.error !== undefined) {
    return [`The conformance test could not check the application: ${report.error.message} Check startCommand, baseUrl and paths.readiness in ${configFileName} and the application output in report.error, then run the test again.`];
  }
  if (report.verdict === 'passed') {
    return [`Every applicable check passed: the application conforms to integration contract ${report.contractVersion}.`, realSignInGuidance(ceaBaseUrl)];
  }
  return [
    'Fix each failed or skipped check: its obligation, contractSection (URL of the section in the integration contract of the public release mirror) and contractSectionHeading name the rule (also in resource cea://integration-contract), observations the behavior seen and hint the remedy. Then run run_conformance_test again until it passes.',
  ];
}
