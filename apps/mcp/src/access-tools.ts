import * as z from 'zod';
import { applicationAccess, applicationIdArgument, projectDirectory, registrationPolicyOf } from './application-tools.js';
import type { CeaApi } from './cea-api.js';
import { dailyInvitationLimitRule, explain } from './cea-api.js';
import { CeaMcpError } from './errors.js';
import type { Settings } from './settings.js';
import type { RegisterTool } from './tool-result.js';
import { managementUrl } from './url.js';

const emailArgument = z.string().describe('E-mail address of the person');

/** Display status of an access-list entry, as the CEA management UI shows it. */
type AccessStatus = 'owner' | 'invited' | 'invitationUndeliverable' | 'active' | 'blocked';

type AccessEntry = {
  readonly email: string | null;
  readonly status: 'OWNER' | 'ACTIVE' | 'BLOCKED';
  readonly invited: boolean;
  readonly invitationUndeliverable: boolean;
};

type UnresolvedInvitation = { readonly email: string; readonly undeliverable: boolean };

type Page<Key extends string, Item> = { readonly [key in Key]: readonly Item[] } & { readonly nextCursor: string | null };

const pageSize = 100;

function accessStatus(entry: AccessEntry): AccessStatus {
  if (entry.status === 'OWNER') return 'owner';
  if (entry.status === 'BLOCKED') return 'blocked';
  if (entry.invited) return entry.invitationUndeliverable ? 'invitationUndeliverable' : 'invited';
  return 'active';
}

/**
 * Invitations and the access list of an invitation-only application (spec
 * mcp-access-management, decision 2). The owner scope reaches e-mail address
 * and status only; resending, access-request decisions, blocking and
 * restoring stay in the CEA management UI.
 */
export function registerAccessTools(
  context: { readonly api: CeaApi; readonly settings: Settings; readonly register: RegisterTool },
): void {
  const { api, settings, register } = context;
  const { linkedApplicationId, readApplication } = applicationAccess(api, settings);
  const accessPage = (id: string) => managementUrl(settings.ceaBaseUrl, `/applications/${encodeURIComponent(id)}/access`);

  /** Resolves the application and refuses an Open one with a next step, before CEA is asked. */
  async function invitationOnlyApplication(input: { readonly applicationId?: string | undefined; readonly projectDirectory?: string | undefined }): Promise<string> {
    const id = await linkedApplicationId(input.applicationId, input.projectDirectory);
    const application = await readApplication(id);
    if (registrationPolicyOf(application) !== 'invitationOnly') {
      throw new CeaMcpError('ceaRejected', explain('applicationNotInvitationOnly') ?? 'The application is open.', {
        businessCode: 'applicationNotInvitationOnly',
        applicationId: id,
        nextSteps: ['Ask the owner whether the application should become invitation-only; if so, call change_registration_policy with registrationPolicy invitationOnly first.'],
      });
    }
    return id;
  }

  async function readAll<Key extends string, Item>(
    query: string,
    field: string,
    items: Key,
    id: string,
  ): Promise<Item[]> {
    const result: Item[] = [];
    let after: string | null = null;
    do {
      const data: { viewer: Record<string, Page<Key, Item>> } = await api.request(query, { id, limit: pageSize, after });
      const page = data.viewer[field]!;
      result.push(...page[items]);
      after = page.nextCursor;
    } while (after !== null);
    return result;
  }

  register('invite_to_application', {
    title: 'Invite a person to a CEA application',
    description: `Invites a person by e-mail address to the project's invitation-only application (or the given application ID). The application must be approved and enabled; ${dailyInvitationLimitRule}. The answer is the same whether or not the address has a CEA account, already has access or belongs to the owner, who has access without an invitation.`,
    inputSchema: z.object({ email: emailArgument, applicationId: applicationIdArgument, projectDirectory }),
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (input) => {
    const id = await invitationOnlyApplication(input);
    const data = await api.request<{ inviteToApplication: { email: string } }>(
      'mutation Invite($input: InviteToApplicationInput!) { inviteToApplication(input: $input) { applicationId email } }',
      { input: { applicationId: id, email: input.email } },
    );
    return {
      status: 'invitationSent',
      applicationId: id,
      // The normalized address the invitation is stored under, as CEA answers it.
      email: data.inviteToApplication.email,
      nextSteps: [
        'CEA e-mails the person a link; they sign in with their existing CEA account or set a password for a new one. Until their first sign-in to the application they are listed as invited.',
        'list_application_access shows the access list; withdraw_invitation corrects a mistyped address while the person is invited.',
      ],
    };
  });

  register('list_application_access', {
    title: 'List who can sign in to a CEA application',
    description: 'Lists the access list of the project\'s invitation-only application (or the given application ID): e-mail address and status (owner, invited, invitationUndeliverable, active, blocked) of every person, the owner first. Block reasons and the access history stay in the CEA management UI.',
    inputSchema: z.object({ applicationId: applicationIdArgument, projectDirectory }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    const id = await invitationOnlyApplication(input);
    const accesses = await readAll<'accesses', AccessEntry>(
      `query Accesses($id: ID!, $limit: Int!, $after: String) { viewer {
        applicationAccesses(applicationId: $id, limit: $limit, after: $after) { accesses { email status invited invitationUndeliverable } nextCursor } } }`,
      'applicationAccesses', 'accesses', id,
    );
    const invitations = await readAll<'invitations', UnresolvedInvitation>(
      `query Invitations($id: ID!, $limit: Int!, $after: String) { viewer {
        unresolvedInvitations(applicationId: $id, limit: $limit, after: $after) { invitations { email undeliverable } nextCursor } } }`,
      'unresolvedInvitations', 'invitations', id,
    );
    return {
      applicationId: id,
      people: [
        ...accesses.map((entry) => ({ email: entry.email, status: accessStatus(entry) })),
        ...invitations.map((invitation) => ({
          email: invitation.email,
          status: invitation.undeliverable ? 'invitationUndeliverable' : 'invited',
        })),
      ],
      nextSteps: [
        `Accepting or declining access requests, blocking, restoring and resending invitations happen in the CEA management UI: ${accessPage(id)}.`,
      ],
    };
  });

  register('withdraw_invitation', {
    title: 'Withdraw an invitation to a CEA application',
    description: 'Withdraws the invitation of an e-mail address while the person is invited (has not signed in to the application yet) and removes the access; the address can be invited again. The answer is the same whether or not the invitation created the person\'s account.',
    inputSchema: z.object({ email: emailArgument, applicationId: applicationIdArgument, projectDirectory }),
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (input) => {
    const id = await invitationOnlyApplication(input);
    const data = await api.request<{ withdrawInvitation: { email: string } }>(
      'mutation Withdraw($input: WithdrawInvitationInput!) { withdrawInvitation(input: $input) { applicationId email } }',
      { input: { applicationId: id, email: input.email } },
    );
    return { status: 'invitationWithdrawn', applicationId: id, email: data.withdrawInvitation.email };
  });
}
