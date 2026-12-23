import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import type { CookieOptions, ErrorRequestHandler, Express, Request, RequestHandler, Response } from 'express';
import type { IdentityResponse, ProtectedApiError, SignInNotice } from '../shared/identity.js';
import type { AuthorizeResult, CeaProvider, SessionCoordinator } from '@initia-group/cea-relying-party';

export const sessionCookie = '__Host-cea_example_session';
export const loginCookie = '__Host-cea_example_login';
const csrfHeader = 'x-cea-example-csrf';

// Browsers treat http://localhost as a secure context, so the __Host- prefix and
// Secure attribute also apply in this local demonstration.
const cookieOptions: CookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const backChannelLogoutPath = '/auth/backchannel-logout';

/**
 * Only same-origin scripts, connections (including Vite's HMR WebSocket) and
 * resources. Inline styles are allowed because Vite's development server
 * injects imported CSS as style elements; inline scripts are not.
 */
const contentSecurityPolicy = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:",
  "font-src 'self'", "connect-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

interface ExampleAppOptions {
  readonly publicOrigin: string;
  readonly provider: CeaProvider;
  /**
   * CEA session handling from @initia-group/cea-relying-party, created with
   * the redirect URI {@link callbackUri}. This application adds only HTTP
   * routes, cookies and views.
   */
  readonly sessions: SessionCoordinator;
  /** Signs cookie values: the stable secret of CEA_EXAMPLE_COOKIE_SECRET; random per process when omitted (tests). */
  readonly cookieSecret?: Buffer;
  /** Serves the frontend after the backend routes and before the final error handler. */
  readonly frontend?: RequestHandler;
}

/** The registered redirect URI of a public origin. */
export const callbackUri = (publicOrigin: string): string => new URL('/auth/callback', publicOrigin).href;

/**
 * HTTP routes of the reference backend: sign-in, callback and the protected
 * identity resource, followed by the frontend and a final error handler.
 */
export function createExampleApp(options: ExampleAppOptions): Express {
  const { provider, publicOrigin, sessions } = options;
  const cookieSecret = options.cookieSecret ?? randomBytes(32);
  const app = express();
  app.disable('x-powered-by');

  const signature = (name: string, id: string): string =>
    createHmac('sha256', cookieSecret).update(`${name}:${id}`).digest('base64url');

  function readCookie(request: Request, name: string): string | null {
    const values = request.headers.cookie?.split(';').map((pair) => pair.trim())
      .filter((pair) => pair.startsWith(`${name}=`)) ?? [];
    if (values.length !== 1) return null;
    const match = /^([\w-]{43})\.([\w-]{43})$/.exec(values[0]!.slice(name.length + 1));
    if (match === null) return null;
    const [, id, provided] = match as unknown as [string, string, string];
    return timingSafeEqual(Buffer.from(provided), Buffer.from(signature(name, id))) ? id : null;
  }

  function setCookie(response: Response, name: string, id: string, maxAge?: number): void {
    response.cookie(name, `${id}.${signature(name, id)}`, { ...cookieOptions, ...(maxAge === undefined ? {} : { maxAge }) });
  }

  const returnToPublicPage = (response: Response, notice: SignInNotice): void =>
    response.redirect(303, `/?${new URLSearchParams({ signIn: notice })}`);
  const apiError = (response: Response, status: number, error: ProtectedApiError | 'csrfRejected' | 'notFound'): void => {
    response.status(status).json({ error });
  };

  const servedOverHttps = new URL(publicOrigin).protocol === 'https:';
  app.use((request, response, next) => {
    response.set({
      'Content-Security-Policy': contentSecurityPolicy,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    if (servedOverHttps) response.set('Strict-Transport-Security', 'max-age=31536000');
    if (request.path.startsWith('/auth/') || request.path.startsWith('/api/')) response.set('Cache-Control', 'no-store');
    next();
  });

  // Server-to-server notifications authenticate with the signed logout token,
  // not browser cookies or CSRF headers. No other route is exempt.
  app.post(backChannelLogoutPath, express.urlencoded({ extended: false, limit: '16kb' }), async (request, response) => {
    const token: unknown = request.body?.logout_token;
    if (typeof token !== 'string' || token.length === 0) { response.status(400).end(); return; }
    const result = await sessions.receiveLogoutToken(token);
    response.status(result === 'applied' ? 200 : result === 'unavailable' ? 503 : 400).end();
  });

  // CSRF protection for every state-changing browser request: the request must
  // come from this origin and carry the custom header a cross-site form cannot set.
  app.use((request, response, next) => {
    if (safeMethods.has(request.method)) {
      next();
      return;
    }
    if (request.get('origin') === publicOrigin && request.get(csrfHeader) === '1') next();
    else apiError(response, 403, 'csrfRejected');
  });

  app.get('/_example/ready', (_request, response) => {
    response.status(204).end();
  });

  app.get('/auth/login', async (_request, response) => {
    const started = await sessions.startSignIn();
    if (started.status !== 'started') {
      returnToPublicPage(response, 'unavailable');
      return;
    }
    setCookie(response, loginCookie, started.pendingSignInId, started.lifetimeMs);
    response.redirect(303, started.authorizationUrl);
  });

  app.get('/auth/callback', async (request, response) => {
    // The library binds the response to the sign-in this browser started and
    // forms the callback URL from the configured redirect URI, never from
    // request headers. A forged state does not consume the pending sign-in.
    const result = await sessions.completeSignIn({
      pendingSignInId: readCookie(request, loginCookie),
      callbackParameters: new URL(request.originalUrl, publicOrigin).searchParams,
      previousSessionId: readCookie(request, sessionCookie),
    });
    if (result.status === 'unknownSignIn') {
      returnToPublicPage(response, 'failed');
      return;
    }
    response.clearCookie(loginCookie, cookieOptions);
    if (result.status !== 'signedIn') {
      // Declined registration confirmation and CEA access denial both arrive as access_denied.
      returnToPublicPage(response, result.status);
      return;
    }
    setCookie(response, sessionCookie, result.sessionId);
    response.redirect(303, '/identity');
  });

  async function authorize(request: Request, response: Response): Promise<AuthorizeResult> {
    const id = readCookie(request, sessionCookie);
    if (id === null) return { status: 'sessionRequired' };
    const result = await sessions.authorize(id);
    if (result.status === 'sessionExpired') response.clearCookie(sessionCookie, cookieOptions);
    return result;
  }

  app.post('/auth/logout', async (request, response) => {
    await sessions.signOut({ pendingSignInId: readCookie(request, loginCookie), sessionId: readCookie(request, sessionCookie) });
    response.clearCookie(sessionCookie, cookieOptions);
    response.clearCookie(loginCookie, cookieOptions);
    try { response.json({ redirectTo: provider.buildLogoutUrl(new URL('/', publicOrigin).href) }); }
    catch { response.json({ redirectTo: '/' }); }
  });

  app.get('/api/identity', async (request, response) => {
    const result = await authorize(request, response);
    if (result.status !== 'authorized') {
      apiError(response, result.status === 'providerUnavailable' ? 503 : 401, result.status);
      return;
    }
    const { identity, accessTokenExpiresAt } = result.session;
    const body: IdentityResponse = {
      subject: identity.subject,
      email: identity.email ?? null,
      name: identity.name ?? null,
      username: identity.username ?? null,
      issuer: provider.issuer,
      clientId: provider.clientId,
      sessionExpiresAt: new Date(accessTokenExpiresAt).toISOString(),
    };
    response.json(body);
  });

  app.all('/api/{*path}', (_request, response) => {
    apiError(response, 404, 'notFound');
  });
  app.all('/auth/{*path}', (_request, response) => {
    apiError(response, 404, 'notFound');
  });

  if (options.frontend !== undefined) app.use(options.frontend);
  app.use(answerErrors);

  return app;
}

/**
 * The final error handler: logs the error on the server and answers with the
 * status only, never with a stack trace or server path. The back-channel
 * logout endpoint answers a malformed request (unknown charset, oversized or
 * undecodable body) with 400 as OpenID Connect Back-Channel Logout requires.
 */
const answerErrors: ErrorRequestHandler = (error: unknown, request, response, next) => {
  console.error(`Request ${request.method} ${request.path} failed:`, error);
  if (response.headersSent) {
    next(error);
    return;
  }
  const reported = (error as { status?: unknown } | null)?.status;
  const clientError = typeof reported === 'number' && reported >= 400 && reported < 500;
  if ((request.route as { path?: unknown } | undefined)?.path === backChannelLogoutPath) {
    response.status(clientError ? 400 : 500).end();
    return;
  }
  response.status(clientError ? reported : 500).json({ error: clientError ? 'badRequest' : 'internalError' });
};
