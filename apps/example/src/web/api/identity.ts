import { protectedApiErrors } from '../../shared/identity';
import type { IdentityResponse, ProtectedApiError } from '../../shared/identity';

export type IdentityResult =
  | { readonly status: 'authorized'; readonly identity: IdentityResponse }
  | { readonly status: ProtectedApiError | 'requestFailed' };

/** Reads the identity from the backend, which authorizes the session cookie. */
export async function fetchIdentity(): Promise<IdentityResult> {
  try {
    const response = await fetch('/api/identity', { headers: { accept: 'application/json' }, credentials: 'same-origin' });
    if (response.ok) return { status: 'authorized', identity: (await response.json()) as IdentityResponse };
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    const error = body?.error;
    const known = protectedApiErrors.find((code): code is ProtectedApiError => code === error);
    return known !== undefined
      ? { status: known }
      : { status: 'requestFailed' };
  } catch {
    return { status: 'requestFailed' };
  }
}
