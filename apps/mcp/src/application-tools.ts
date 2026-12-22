import * as z from 'zod';
import type { CeaApi } from './cea-api.js';
import { CeaMcpError } from './errors.js';
import { recommendationsFor, validateApplicationInput, type OidcConfiguration } from './oidc-rules.js';
import { projectLinkFileName, readProjectLink, resolveProjectDirectory, writeProjectLink } from './project-link.js';
import type { Settings } from './settings.js';
import type { RegisterTool, Structured } from './tool-result.js';
import { managementUrl } from './url.js';


const oidcConfiguration = z.object({
  clientType: z.enum(['confidential', 'public']).describe('confidential (recommended, needs a backend) or public (browser-only)'),
  redirectUris: z.array(z.string()).describe('Exact callback URIs: production https URIs and http://localhost URIs for local development'),
  postLogoutRedirectUris: z.array(z.string()).optional(),
  backChannelLogoutUrl: z.string().optional().describe('Confidential clients only: public https URL of the production backend; leave it out while every redirect URI is a loopback address (localhost, 127.0.0.1, [::1])'),
  webOrigins: z.array(z.string()).optional().describe('Public clients only: scheme, host and optional port'),
  startUrl: z.string().optional(),
});

/** Decision 2026-12-22 (docs/specs/mcp-access-management.md): Open unless the developer chooses Invitation only. */
const registrationPolicyArgument = z.enum(['open', 'invitationOnly'])
  .describe('Who may sign in: open (every CEA account confirms the registration itself) or invitationOnly (only people the owner invites; recommended for internal tools)');
export type RegistrationPolicy = z.infer<typeof registrationPolicyArgument>;

/** The registration policy as the MCP tools name it and as the CEA API's enum. */
const registrationPolicyValues = { open: 'OPEN', invitationOnly: 'INVITATION_ONLY' } as const;

export function registrationPolicyOf(application: Pick<ApplicationData, 'registrationPolicy'>): RegistrationPolicy {
  return application.registrationPolicy === registrationPolicyValues.invitationOnly ? 'invitationOnly' : 'open';
}

function policyInput(registrationPolicy: RegistrationPolicy): ApplicationData['registrationPolicy'] {
  return registrationPolicyValues[registrationPolicy];
}

export const projectDirectory = z.string().optional()
  .describe('Absolute project directory holding cea-integration.json; defaults to the directory the MCP server runs in');
export const applicationIdArgument = z.string().optional()
  .describe(`Application ID; defaults to the one in ${projectLinkFileName}`);

const applicationFields = `id version name isArchived registrationPolicy reviewStatus reviewReason availability availabilityReason
  technicalStatus provisioningErrorCode oidcClientId oidcIssuer
  oidcConfiguration { clientType redirectUris postLogoutRedirectUris backChannelLogoutUrl webOrigins startUrl }`;

export type ApplicationData = {
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly isArchived: boolean;
  readonly registrationPolicy: (typeof registrationPolicyValues)[RegistrationPolicy];
  readonly reviewStatus: 'IN_REVIEW' | 'APPROVED' | 'CHANGES_REQUIRED' | 'REJECTED';
  readonly reviewReason: string | null;
  readonly availability: 'ENABLED' | 'DISABLED';
  readonly availabilityReason: string | null;
  readonly technicalStatus: 'NOT_PROVISIONED' | 'PROVISIONING' | 'ACTIVE' | 'PROVISIONING_FAILED';
  readonly provisioningErrorCode: string | null;
  readonly oidcClientId: string;
  readonly oidcIssuer: string | null;
  readonly oidcConfiguration: (Omit<OidcConfiguration, 'clientType'> & { readonly clientType: 'CONFIDENTIAL' | 'PUBLIC' }) | null;
};

export function withoutNulls(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null && entry !== undefined));
}

function nextSteps(application: ApplicationData): string[] {
  if (application.isArchived) {
    return ['The application is archived. Its owner can restore it in the CEA management UI; the MCP server cannot archive or restore applications.'];
  }
  const updateHint = 'update_oidc_configuration changes the OIDC configuration, for example to add redirect URIs; the client type cannot change once provisioning has started.';
  switch (application.reviewStatus) {
    case 'IN_REVIEW':
      return ['The application is In Review. A platform administrator decides manually; CEA e-mails the owner the decision. Check again later with the status prompt.', updateHint];
    case 'CHANGES_REQUIRED':
      return [
        `CEA requires changes: ${application.reviewReason ?? 'see the review reason'}. Edit the name or OIDC configuration and resubmit with resubmit_application; the application then returns to In Review.`,
      ];
    case 'REJECTED':
      return ['The application was rejected. Rejection is final: it cannot be resubmitted or changed. You may submit a new application with another application ID (register prompt).'];
    case 'APPROVED':
      if (application.availability === 'DISABLED') {
        return [`The application is approved but disabled by a platform administrator${application.availabilityReason === null ? '' : ` (${application.availabilityReason})`}. Nobody can sign in until it is enabled again.`, updateHint];
      }
      if (application.technicalStatus === 'ACTIVE') {
        return ['The application is Approved, Enabled and technically Active: step 2 (implementation and conformance test) can start.', updateHint];
      }
      if (application.technicalStatus === 'PROVISIONING_FAILED') {
        return [`Provisioning failed (${application.provisioningErrorCode ?? 'no error code'}). A platform administrator has to retry it.`, updateHint];
      }
      return ['The application is approved; CEA is setting up its OIDC client. Check again in a few minutes.', updateHint];
  }
}

function statusOf(application: ApplicationData): Structured {
  const configuration = application.oidcConfiguration;
  return {
    application: withoutNulls({
      id: application.id,
      name: application.name,
      clientId: application.oidcClientId,
      issuer: application.oidcIssuer,
      registrationPolicy: registrationPolicyOf(application),
      reviewStatus: application.reviewStatus,
      reviewReason: application.reviewReason,
      availability: application.availability,
      availabilityReason: application.availabilityReason,
      technicalActivation: application.technicalStatus,
      provisioningErrorCode: application.provisioningErrorCode,
      isArchived: application.isArchived,
      oidcConfiguration: configuration === null ? null : withoutNulls({
        ...configuration,
        clientType: configuration.clientType === 'PUBLIC' ? 'public' : 'confidential',
      }),
    }),
    nextSteps: nextSteps(application),
  };
}

/** The GraphQL input: client type as enum, absent optional values omitted. */
function oidcInput(configuration: OidcConfiguration): Structured {
  return withoutNulls({ ...configuration, clientType: configuration.clientType === 'public' ? 'PUBLIC' : 'CONFIDENTIAL' });
}

/** Reads the owner's applications; resolves the application of the project link. */
export function applicationAccess(api: CeaApi, settings: Settings) {
  async function linkedApplicationId(applicationId: string | undefined, directoryArgument: string | undefined): Promise<string> {
    if (applicationId !== undefined) return applicationId;
    const directory = await resolveProjectDirectory(directoryArgument, settings.projectDirectory);
    const link = await readProjectLink(directory);
    if (link === undefined) {
      throw new CeaMcpError('projectNotLinked', `${projectLinkFileName} is missing in ${directory}. Pass the application ID or submit the application first.`);
    }
    if (link.ceaBaseUrl !== settings.ceaBaseUrl) {
      throw new CeaMcpError('projectLinkedElsewhere',
        `This project is linked to the CEA at ${link.ceaBaseUrl}, but the MCP server uses ${settings.ceaBaseUrl}. Start the server with --base-url ${link.ceaBaseUrl}.`,
        { linkedCeaBaseUrl: link.ceaBaseUrl, ceaBaseUrl: settings.ceaBaseUrl });
    }
    return link.applicationId;
  }

  async function readApplication(id: string): Promise<ApplicationData> {
    const data = await api.request<{ viewer: { application: ApplicationData | null } }>(
      `query Application($id: ID!) { viewer { application(id: $id) { ${applicationFields} } } }`, { id });
    if (data.viewer.application === null) {
      throw new CeaMcpError('applicationNotFound', `No application with the ID ${id} belongs to your CEA account.`, { applicationId: id });
    }
    return data.viewer.application;
  }
  return { linkedApplicationId, readApplication };
}

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * CEA's refusals of a submission that only the owner can resolve, in the CEA
 * management UI: the owner scope of the MCP server can neither archive an
 * application nor accept the data processing agreement (specification
 * public-beta).
 */
function submissionRefusal(error: unknown, ceaBaseUrl: string): unknown {
  if (!(error instanceof CeaMcpError) || error.code !== 'ceaRejected') return error;
  const page = (path: string) => managementUrl(ceaBaseUrl, path);
  switch (error.details['businessCode']) {
    case 'applicationLimitReached':
      return new CeaMcpError(error.code, error.message, {
        ...error.details,
        managementUrl: page('/applications'),
        nextSteps: [
          `Archive an application you no longer need in the CEA management UI (${page('/applications')}) to free a slot; the MCP server cannot archive applications. An approved application can be archived once a platform administrator has disabled it.`,
          'Then call submit_application again with the same input.',
        ],
      });
    case 'dataProcessingAgreementRequired':
      return new CeaMcpError(error.code, error.message, {
        ...error.details,
        managementUrl: page('/applications/new'),
        nextSteps: [
          `Ask the owner to open ${page('/applications/new')} in the CEA management UI and accept the data processing agreement there (Accept, with a link to the agreement's text); the MCP server cannot accept it.`,
          'Then call submit_application again with the same input.',
        ],
      });
    default:
      return error;
  }
}

/** Step 1 tools: validate, submit, status, edit and resubmit, update the OIDC configuration. */
export function registerApplicationTools(
  context: { readonly api: CeaApi; readonly settings: Settings; readonly register: RegisterTool },
): void {
  const { api, settings, register } = context;
  const validationOptions = { allowLoopbackBackChannelLogout: loopbackHosts.has(new URL(settings.ceaBaseUrl).hostname) };

  function requireValid(input: Parameters<typeof validateApplicationInput>[0]): void {
    const problems = validateApplicationInput(input, validationOptions);
    if (problems.length > 0) {
      throw new CeaMcpError('validationFailed', 'The input violates CEA\'s rules; nothing was sent to CEA. Fix every problem and try again.', { problems });
    }
  }

  const { linkedApplicationId, readApplication } = applicationAccess(api, settings);

  register('validate_oidc_configuration', {
    title: 'Validate an application for CEA',
    description: 'Checks an application ID, name, OIDC configuration and registration policy against the rules of the CEA integration contract locally and reports every problem at once, plus recommendations. Sends nothing to CEA.',
    inputSchema: z.object({
      applicationId: z.string().optional(),
      name: z.string().optional(),
      oidcConfiguration,
      registrationPolicy: registrationPolicyArgument.optional(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (input) => {
    const problems = validateApplicationInput(input, validationOptions);
    return {
      valid: problems.length === 0,
      problems,
      recommendations: recommendationsFor(input.oidcConfiguration),
      registrationPolicy: input.registrationPolicy ?? 'open',
    };
  });

  register('submit_application', {
    title: 'Submit an application to CEA',
    description: `Submits a new application for review as the signed-in owner, with the chosen registration policy (open when omitted), and records the CEA base URL and application ID in ${projectLinkFileName} in the project root (no secrets). The application is then In Review until a platform administrator decides manually.`,
    inputSchema: z.object({
      applicationId: z.string().describe('3 to 40 lowercase letters, digits and single hyphens; starts with a letter; becomes part of the client ID app-<application ID>'),
      name: z.string(),
      oidcConfiguration,
      registrationPolicy: registrationPolicyArgument.optional(),
      projectDirectory,
    }),
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input) => {
    const directory = await resolveProjectDirectory(input.projectDirectory, settings.projectDirectory);
    requireValid(input);
    await api.request(
      'mutation Submit($input: SubmitApplicationInput!) { submitApplication(input: $input) { applicationId } }',
      { input: {
        id: input.applicationId,
        name: input.name,
        oidcConfiguration: oidcInput(input.oidcConfiguration),
        registrationPolicy: policyInput(input.registrationPolicy ?? 'open'),
      } },
    ).catch((error: unknown) => { throw submissionRefusal(error, settings.ceaBaseUrl); });
    const previous = await readProjectLink(directory).catch(() => undefined);
    const path = await writeProjectLink(directory, { ceaBaseUrl: settings.ceaBaseUrl, applicationId: input.applicationId });
    return {
      ...statusOf(await readApplication(input.applicationId)),
      projectLink: withoutNulls({
        path,
        ceaBaseUrl: settings.ceaBaseUrl,
        applicationId: input.applicationId,
        replacedApplicationId: previous !== undefined && previous.applicationId !== input.applicationId ? previous.applicationId : null,
      }),
    };
  });

  register('get_application_status', {
    title: 'Show the CEA application status',
    description: `Reads the registration policy, review status, review reason, availability, technical activation and OIDC configuration of the project's application (from ${projectLinkFileName}) or of the given application ID, with the next steps.`,
    inputSchema: z.object({ applicationId: applicationIdArgument, projectDirectory }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => statusOf(await readApplication(await linkedApplicationId(input.applicationId, input.projectDirectory))));

  register('resubmit_application', {
    title: 'Edit and resubmit a CEA application',
    description: 'For an application in Changes Required: replaces its name and OIDC configuration and resubmits it for review.',
    inputSchema: z.object({ applicationId: applicationIdArgument, name: z.string(), oidcConfiguration, projectDirectory }),
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input) => {
    const id = await linkedApplicationId(input.applicationId, input.projectDirectory);
    requireValid({ name: input.name, oidcConfiguration: input.oidcConfiguration });
    const current = await readApplication(id);
    await api.request(
      'mutation Resubmit($input: ResubmitApplicationInput!) { resubmitApplication(input: $input) { applicationId } }',
      { input: { id, name: input.name, oidcConfiguration: oidcInput(input.oidcConfiguration), expectedVersion: current.version } },
    );
    return statusOf(await readApplication(id));
  });

  register('update_oidc_configuration', {
    title: 'Update the OIDC configuration of a CEA application',
    description: 'Replaces the OIDC configuration of an application that is neither archived nor rejected, for example to add redirect URIs. The client type cannot change once provisioning has started.',
    inputSchema: z.object({ applicationId: applicationIdArgument, oidcConfiguration, projectDirectory }),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (input) => {
    const id = await linkedApplicationId(input.applicationId, input.projectDirectory);
    requireValid({ oidcConfiguration: input.oidcConfiguration });
    const current = await readApplication(id);
    await api.request(
      'mutation Update($input: UpdateOidcConfigurationInput!) { updateOidcConfiguration(input: $input) { applicationId } }',
      { input: { id, oidcConfiguration: oidcInput(input.oidcConfiguration), expectedVersion: current.version } },
    );
    return statusOf(await readApplication(id));
  });

  register('change_registration_policy', {
    title: 'Change the registration policy of a CEA application',
    description: 'Switches an application between open and invitationOnly. Needs no review; refused while the application is archived or rejected. Existing access records stay unchanged; once provisioning has started, CEA updates the sign-in configuration again.',
    inputSchema: z.object({ applicationId: applicationIdArgument, registrationPolicy: registrationPolicyArgument, projectDirectory }),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (input) => {
    const id = await linkedApplicationId(input.applicationId, input.projectDirectory);
    const current = await readApplication(id);
    await api.request(
      'mutation Change($input: ChangeRegistrationPolicyInput!) { changeRegistrationPolicy(input: $input) { applicationId } }',
      { input: { id, registrationPolicy: policyInput(input.registrationPolicy), expectedVersion: current.version } },
    );
    return statusOf(await readApplication(id));
  });
}
