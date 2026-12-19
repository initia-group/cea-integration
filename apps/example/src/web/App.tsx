import type { ReactElement } from 'react';
import { fetchIdentity } from './api/identity';
import { postLogout } from './api/logout';
import { IdentityPage } from './pages/IdentityPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { PublicPage, readSignInNotice } from './pages/PublicPage';

/**
 * Two routes, resolved on full page loads. Routing only selects a view: the
 * identity is released by the backend, never by this frontend.
 */
export function App({ path, search }: { readonly path: string; readonly search: string }): ReactElement {
  if (path === '/') return <PublicPage notice={readSignInNotice(search)} />;
  if (path === '/identity') return <IdentityPage loadIdentity={fetchIdentity} logout={postLogout} />;
  return <NotFoundPage />;
}
