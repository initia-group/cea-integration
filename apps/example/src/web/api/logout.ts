export type LogoutResult =
  | { readonly status: 'signedOut'; readonly redirectTo: string }
  | { readonly status: 'requestFailed' };

/** Ends the backend session before continuing to provider sign-out. */
export async function postLogout(): Promise<LogoutResult> {
  try {
    const response = await fetch('/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-CEA-Example-CSRF': '1' },
    });
    if (!response.ok) return { status: 'requestFailed' };
    const body = await response.json() as { redirectTo: string };
    return { status: 'signedOut', redirectTo: body.redirectTo };
  } catch {
    return { status: 'requestFailed' };
  }
}
