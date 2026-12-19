/**
 * The obligations of the CEA integration contract that this package checks.
 * docs/integration-contract.md is their single source; a test proves that every
 * identifier, title, client profile and section here matches the contract.
 */
export const contractVersion = '0.1.0';

export type ClientType = 'confidential' | 'public';

export interface Obligation {
  readonly id: string;
  readonly title: string;
  /** Client profiles the obligation applies to (contract, "Client profiles"). */
  readonly clientTypes: readonly ClientType[];
  /**
   * Contract section holding the normative text: the URL of the contract on
   * the default branch of the public release mirror, with the section anchor.
   */
  readonly section: string;
  /** Heading of that section. */
  readonly sectionHeading: string;
}

const both: readonly ClientType[] = ['confidential', 'public'];
const confidential: readonly ClientType[] = ['confidential'];
/**
 * The contract on the default branch of the public release mirror, which
 * always holds the latest release (product decision of 2026-12-18, #320).
 */
const contractUrl = 'https://github.com/initia-group/cea-integration/blob/main/docs/integration-contract.md';

const sections = {
  'sign-in': 'Sign-in',
  'access-denied': 'Access denied',
  'tokens-and-claims': 'Tokens and claims',
  'sessions-and-refresh': 'Sessions and refresh',
  'back-channel-logout': 'Back-channel logout',
} as const;

const obligation = (id: string, title: string, anchor: keyof typeof sections, clientTypes = both): Obligation =>
  ({ id, title, clientTypes, section: `${contractUrl}#${anchor}`, sectionHeading: sections[anchor] });

export const obligations = {
  signIn: obligation('CEA-SIGNIN-01', 'Use only the authorization-code flow', 'sign-in'),
  signInBinding: obligation('CEA-SIGNIN-03', 'Bind `state` and `nonce` to the sign-in and accept each response once',
    'sign-in'),
  accessDenied: obligation('CEA-DENY-01', 'Create no session on `access_denied` or any other authorization error',
    'access-denied'),
  codeExchangeFailure: obligation('CEA-DENY-02', 'Create no session when the code exchange fails', 'access-denied'),
  signature: obligation('CEA-TOKEN-01', 'Verify the token signature', 'tokens-and-claims'),
  issuer: obligation('CEA-TOKEN-02', 'Verify the issuer', 'tokens-and-claims'),
  audience: obligation('CEA-TOKEN-03', 'Verify audience and authorized party', 'tokens-and-claims'),
  expiry: obligation('CEA-TOKEN-04', 'Reject expired tokens', 'tokens-and-claims'),
  tokenType: obligation('CEA-TOKEN-05', 'Accept only access tokens as bearer credentials', 'tokens-and-claims'),
  idToken: obligation('CEA-TOKEN-06', 'Validate the ID token', 'tokens-and-claims'),
  sessionLifetime: obligation('CEA-SESSION-01',
    'Do not extend a session beyond the access token without a successful refresh', 'sessions-and-refresh'),
  refreshSerialized: obligation('CEA-REFRESH-01', 'Serialize refreshes per session', 'sessions-and-refresh'),
  refreshRotation: obligation('CEA-REFRESH-02', 'Replace the refresh token with the rotated one', 'sessions-and-refresh'),
  refreshFailure: obligation('CEA-REFRESH-03', 'End the local session when a refresh fails', 'sessions-and-refresh'),
  logoutEndpoint: obligation('CEA-LOGOUT-01', 'Receive logout tokens at the registered endpoint', 'back-channel-logout',
    confidential),
  logoutValidation: obligation('CEA-LOGOUT-02', 'Validate every logout token before changing sessions',
    'back-channel-logout', confidential),
  logoutAddressing: obligation('CEA-LOGOUT-03', 'Address sessions by `sid`, otherwise by `sub`', 'back-channel-logout',
    confidential),
  logoutBoundaries: obligation('CEA-LOGOUT-04', 'Apply the version boundaries', 'back-channel-logout', confidential),
  logoutReplay: obligation('CEA-LOGOUT-05', 'Process repeated logout tokens idempotently', 'back-channel-logout',
    confidential),
  logoutAcknowledgement: obligation('CEA-LOGOUT-06', 'Acknowledge a logout only after applying it', 'back-channel-logout',
    confidential),
  logoutRace: obligation('CEA-LOGOUT-07', 'Do not let a running sign-in or refresh resurrect a logged-out session',
    'back-channel-logout', confidential),
} as const satisfies Record<string, Obligation>;

/**
 * Whether an authorization request asked for an OpenID Connect sign-in, as
 * CEA-SIGNIN-01 requires. Without the scope `openid`, CEA's Keycloak signs in
 * as plain OAuth 2.0 and its token responses carry no ID token (#295).
 */
export const requestsOpenId = (parameters: Readonly<Record<string, string>>): boolean =>
  (parameters['scope'] ?? '').split(' ').includes('openid');
