import { CeaMcpError } from './errors.js';
import type { Account, OwnerSession } from './owner-session.js';

type GraphQLError = { readonly message?: string; readonly extensions?: { readonly code?: string; readonly businessCode?: string } };
type GraphQLBody = { readonly data?: Record<string, unknown> | null; readonly errors?: readonly GraphQLError[] };

/**
 * One authenticated GraphQL request. `tokenRejected` means CEA rejected the
 * bearer token before running the operation, so a refreshed token may succeed.
 * A deactivated account fails with `inactiveAccount` instead: a refresh cannot
 * help, and the credential is kept because a platform administrator can
 * reactivate the account and CEA checks the account on every request.
 * `unknownOutcome` replaces the error of every failure after which CEA may
 * have run the operation.
 */
async function post(
  apiUrl: string, accessToken: string, query: string, variables: unknown, unknownOutcome?: () => CeaMcpError,
): Promise<GraphQLBody | 'tokenRejected'> {
  let response: Response;
  try {
    response = await fetch(apiUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw unknownOutcome?.() ?? new CeaMcpError('ceaUnavailable', `The CEA API is not reachable at ${new URL(apiUrl).origin}.`);
  }
  const body = await response.json().catch(() => ({})) as GraphQLBody & { readonly error?: string };
  if (unknownOutcome !== undefined && response.status !== 401 &&
      !(response.status === 503 && body.error === 'authenticationUnavailable') &&
      (!response.ok || body.errors?.some((error) => error.extensions?.code === 'INTERNAL_SERVER_ERROR') === true)) {
    throw unknownOutcome();
  }
  if (response.status === 401 && body.error === 'inactiveAccount') {
    throw new CeaMcpError('inactiveAccount',
      'Your CEA account is inactive: a platform administrator deactivated it, so the MCP server stops acting for it. Only a platform administrator can reactivate it; your sign-in is kept for that case.');
  }
  if (response.status === 401) return 'tokenRejected';
  if (response.status === 503) throw new CeaMcpError('ceaUnavailable', 'CEA cannot verify sign-ins at the moment. Try again later.');
  if (!response.ok && body.errors === undefined) throw new CeaMcpError('ceaUnavailable', `The CEA API answered HTTP ${response.status}.`);
  return body;
}

function rejection(error: GraphQLError): CeaMcpError {
  const businessCode = error.extensions?.businessCode;
  const code = error.extensions?.code;
  if (businessCode === 'ownerScopeForbidden') {
    return new CeaMcpError('ceaRejected', 'CEA does not allow this operation through the MCP server.', { businessCode });
  }
  if (code === 'INTERNAL_SERVER_ERROR') return new CeaMcpError('ceaUnavailable', 'CEA could not complete the request. Try again later.');
  return new CeaMcpError('ceaRejected', explain(businessCode) ?? error.message ?? 'CEA rejected the request.', {
    ...(businessCode === undefined ? {} : { businessCode }),
    ...(code === undefined ? {} : { graphqlCode: code }),
  });
}

/** Plain-language explanations of CEA's business codes for the operations of step 1 and the invitations; tools add next steps where the owner has to act. */
/** The owner's daily invitation limit (spec invitation-only-registration, decision 8), as the tools describe it. */
export const dailyInvitationLimitRule = 'at most 50 invitations per application and day';

const explanations: Readonly<Record<string, string>> = {
  applicationIdInvalid: 'The application ID must be 3 to 40 lowercase letters, digits and single hyphens, start with a letter and not end with a hyphen.',
  applicationNameRequired: 'The application needs a name.',
  applicationCreationConflict: 'An application with this ID already exists. Choose another ID.',
  applicationNotFound: 'No application with this ID belongs to your account.',
  applicationOwnerRequired: 'No application with this ID belongs to your account.',
  applicationArchived: 'The application is archived. Restore it in the CEA management UI first.',
  applicationRejected: 'The application was rejected. Rejection is final; submit a new application with another ID.',
  applicationChangesNotRequested: 'CEA did not request changes; only an application in Changes Required can be resubmitted.',
  applicationVersionConflict: 'The application changed in the meantime. Read its status and try again.',
  applicationResubmissionConflict: 'The application changed in the meantime. Read its status and try again.',
  oidcClientTypeImmutable: 'The client type cannot change once provisioning has started. Another client type requires a new application.',
  oidcClientTypeInvalid: 'The client type must be confidential or public.',
  oidcRedirectUrisInvalid: 'Redirect URIs must be absolute https URLs, or http://localhost or http://127.0.0.1 with any port, without fragment or wildcard; at least one is required.',
  oidcPostLogoutRedirectUrisInvalid: 'Post-logout redirect URIs must be absolute https URLs, or http://localhost or http://127.0.0.1 with any port, without fragment or wildcard.',
  oidcStartUrlInvalid: 'The start URL must be an absolute https URL, or http://localhost or http://127.0.0.1 with any port, without fragment or wildcard.',
  oidcBackChannelLogoutUrlRequired: 'A confidential client needs a back-channel logout URL as soon as one redirect URI is not a loopback address (localhost, 127.0.0.1 or [::1]).',
  oidcBackChannelLogoutUrlInvalid: 'The back-channel logout URL must use https with a public DNS host name, without IP address, user information or fragment.',
  oidcBackChannelLogoutUrlForbidden: 'A public client cannot have a back-channel logout URL.',
  oidcWebOriginsForbidden: 'Only public clients may register web origins.',
  oidcWebOriginsInvalid: 'Web origins consist of scheme, host and optional port, without path.',
  activeConfidentialClientRequired: 'CEA generates client secrets only for confidential clients whose technical activation is Active.',
  clientSecretGenerationDisabled: 'This CEA installation does not generate client secrets.',
  activeAccountRequired: 'Your CEA account is inactive.',
  accountNotFound: 'CEA does not know your account. Sign in again.',
  applicationLimitReached: 'Application limit reached: your account already has the maximum number of applications. Archived and rejected applications do not count.',
  applicationNotApproved: 'Invitations need an approved application; a platform administrator has not approved it yet.',
  applicationDisabled: 'The application is disabled; invitations need an enabled application.',
  applicationNotInvitationOnly: 'The application is open: every person with a CEA account registers by confirming it, so invitations and the access list are not available through the MCP server.',
  invitationLimitReached: `Invitation limit reached: ${dailyInvitationLimitRule}. Try again tomorrow.`,
  invitationEmailInvalid: 'The e-mail address is not valid.',
  invitationNotFound: 'No invitation exists for this e-mail address.',
  invitationNotPending: 'The person has already signed in, so the invitation can no longer be withdrawn; only blocking applies, in the CEA management UI.',
  dataProcessingAgreementRequired: 'Your account has not accepted the current data processing agreement (AVV) of CEA, which every submission requires. Only the owner can accept it, in the CEA management UI.',
};

export function explain(businessCode: string | undefined): string | undefined {
  return businessCode === undefined ? undefined : explanations[businessCode];
}

/**
 * The owner-scoped CEA GraphQL API (ADR 0007). A rejected access token is
 * refreshed once; a second rejection means the sign-in has ended.
 */
export function createCeaApi(session: Pick<OwnerSession, 'access' | 'forget'>) {
  async function request<Data>(
    query: string,
    variables: unknown = {},
    options: { readonly unknownOutcome?: () => CeaMcpError } = {},
  ): Promise<Data> {
    let access = await session.access();
    let body = await post(access.apiUrl, access.accessToken, query, variables, options.unknownOutcome);
    if (body === 'tokenRejected') {
      access = await session.access(access.accessToken);
      body = await post(access.apiUrl, access.accessToken, query, variables, options.unknownOutcome);
    }
    if (body === 'tokenRejected') {
      await session.forget();
      throw new CeaMcpError('signInRequired', 'CEA no longer accepts your sign-in. Call sign_in; it opens the browser.');
    }
    const [error] = body.errors ?? [];
    if (error !== undefined) throw rejection(error);
    return (body.data ?? {}) as Data;
  }
  return { request };
}

export type CeaApi = ReturnType<typeof createCeaApi>;

/** Verifies a fresh access token: the account CEA links to it. Used during sign-in. */
export async function readAccount(apiUrl: string, accessToken: string): Promise<Account> {
  const body = await post(apiUrl, accessToken, '{ viewer { identity { accountId } } }', {});
  if (body === 'tokenRejected') {
    throw new CeaMcpError('accountNotUsable',
      'CEA did not accept this sign-in. Verify the e-mail address of your CEA account (see the e-mail CEA sent after registration) and call sign_in again.');
  }
  const [error] = body.errors ?? [];
  if (error !== undefined) throw rejection(error);
  const accountId = (body.data?.['viewer'] as { identity?: { accountId?: unknown } } | undefined)?.identity?.accountId;
  if (typeof accountId !== 'string') throw new CeaMcpError('ceaUnavailable', 'CEA answered without an account.');
  return { accountId };
}
