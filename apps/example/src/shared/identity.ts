/** Response of GET /api/identity, the reference application's protected resource. */
export interface IdentityResponse {
  readonly subject: string;
  readonly email: string | null;
  readonly name: string | null;
  readonly username: string | null;
  readonly issuer: string;
  readonly clientId: string;
  /** ISO 8601 time at which the backend stops accepting this session without a refresh. */
  readonly sessionExpiresAt: string;
}

/** Error codes of the protected API; the response body is `{ "error": code }`. */
export const protectedApiErrors = ['sessionRequired', 'sessionExpired', 'providerUnavailable'] as const;
export type ProtectedApiError = (typeof protectedApiErrors)[number];

/** Outcome of a sign-in that returns to the public page, as the `signIn` query parameter. */
export type SignInNotice = 'accessDenied' | 'failed' | 'unavailable';

export const signInNotices: readonly SignInNotice[] = ['accessDenied', 'failed', 'unavailable'];
