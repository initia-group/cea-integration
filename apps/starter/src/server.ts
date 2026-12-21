// Minimal Express application signed in through CEA. Fill in CEA_ISSUER,
// CEA_CLIENT_ID and CEA_CLIENT_SECRET (in .env or the shell) and run `npm start`.
// Everything CEA-specific (discovery, PKCE, token validation, refresh and
// back-channel logout) is done by @initia-group/cea-relying-party; this file only
// maps routes and cookies to its calls. See README.md before going to production.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';
import type { CookieOptions, ErrorRequestHandler, Request, Response } from 'express';
import {
  createDevelopmentMemoryLock, createDevelopmentMemoryReplayLedger, createDevelopmentMemorySessionStore,
  createSessionCoordinator, defaultSignInLifetimeMs, discoverCeaProvider, isLoopback,
} from '@initia-group/cea-relying-party';
import type { AuthorizeResult, SessionIdentity } from '@initia-group/cea-relying-party';

// ---- Configuration -----------------------------------------------------------

function setting(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

const missing = ['CEA_ISSUER', 'CEA_CLIENT_ID', 'CEA_CLIENT_SECRET'].filter((name) => setting(name) === undefined);
if (missing.length > 0) {
  console.error(`Missing ${missing.join(', ')}. Copy .env.example to .env and fill in the values CEA shows ` +
    'for your approved application (see README.md).');
  process.exit(1);
}
const issuer = setting('CEA_ISSUER')!;
const clientId = setting('CEA_CLIENT_ID')!;
const clientSecret = setting('CEA_CLIENT_SECRET')!;
const port = Number(setting('PORT') ?? '3000');
/** The origin the browser uses; the registered redirect URI is `${publicOrigin}/auth/callback`. */
const publicOrigin = new URL(setting('PUBLIC_ORIGIN') ?? `http://localhost:${port}`).origin;
const signInLifetimeMs = Number(setting('SIGN_IN_LIFETIME_SECONDS') ?? defaultSignInLifetimeMs / 1_000) * 1_000;
const { protocol, hostname } = new URL(publicOrigin);
if (protocol !== 'https:' && !(protocol === 'http:' && isLoopback(hostname))) {
  console.error('PUBLIC_ORIGIN must use https, or http on localhost.');
  process.exit(1);
}

// ---- CEA sign-in -------------------------------------------------------------

const provider = await discoverCeaProvider({ issuer, clientId, clientSecret }).catch((failure: unknown) => {
  console.error(`Cannot reach CEA at ${issuer}: ${failure instanceof Error ? failure.message : String(failure)}. ` +
    'Check CEA_ISSUER: use the exact issuer CEA shows for your application.');
  process.exit(1);
});
const sessions = createSessionCoordinator({
  provider,
  redirectUri: `${publicOrigin}/auth/callback`,
  signInLifetimeMs,
  // Development only: in-memory storage of this process. Replace all three
  // before production (README.md, "Before production").
  sessions: createDevelopmentMemorySessionStore(),
  replayLedger: createDevelopmentMemoryReplayLedger(),
  lock: createDevelopmentMemoryLock(),
});

// ---- Cookies -----------------------------------------------------------------

// The session cookie carries only an opaque, signed session ID; tokens stay on
// the server. Browsers treat http://localhost as secure, so `Secure` and the
// `__Host-` prefix work locally too.
const sessionCookie = '__Host-session';
const signInCookie = '__Host-sign_in';
const cookieOptions: CookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };
// A per-process key: sessions live in memory and end with the process anyway.
const cookieKey = randomBytes(32);
const sign = (name: string, id: string): string => createHmac('sha256', cookieKey).update(`${name}:${id}`).digest('base64url');

function readCookie(request: Request, name: string): string | null {
  const values = (request.headers.cookie ?? '').split(';').map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${name}=`)).map((pair) => pair.slice(name.length + 1));
  const [id, signature] = values.length === 1 ? values[0]!.split('.') : [];
  if (id === undefined || signature === undefined) return null;
  const expected = Buffer.from(sign(name, id));
  const provided = Buffer.from(signature);
  return provided.length === expected.length && timingSafeEqual(provided, expected) ? id : null;
}

function setCookie(response: Response, name: string, id: string, maxAge?: number): void {
  response.cookie(name, `${id}.${sign(name, id)}`, maxAge === undefined ? cookieOptions : { ...cookieOptions, maxAge });
}

async function authorize(request: Request, response: Response): Promise<AuthorizeResult> {
  const sessionId = readCookie(request, sessionCookie);
  if (sessionId === null) return { status: 'sessionRequired' };
  const result = await sessions.authorize(sessionId);
  if (result.status === 'sessionExpired') response.clearCookie(sessionCookie, cookieOptions);
  return result;
}

// ---- Routes ------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use((_request, response, next) => {
  response.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
  next();
});

// CEA calls this server to server with a signed logout token: no cookies, no CSRF check.
app.post('/auth/backchannel-logout', express.urlencoded({ extended: false, limit: '16kb' }), async (request, response) => {
  const token: unknown = request.body?.logout_token;
  if (typeof token !== 'string' || token === '') {
    response.status(400).end();
    return;
  }
  const result = await sessions.receiveLogoutToken(token);
  response.status(result === 'applied' ? 200 : result === 'unavailable' ? 503 : 400).end();
});

// Every other state-changing request must come from this application's own pages.
app.use((request, response, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method) || request.get('origin') === publicOrigin) next();
  else response.status(403).end();
});

app.get('/ready', (_request, response) => {
  response.status(204).end();
});

app.get('/auth/login', async (_request, response) => {
  const started = await sessions.startSignIn();
  if (started.status !== 'started') {
    response.redirect(303, '/?signIn=unavailable');
    return;
  }
  setCookie(response, signInCookie, started.pendingSignInId, started.lifetimeMs);
  response.redirect(303, started.authorizationUrl);
});

app.get('/auth/callback', async (request, response) => {
  const result = await sessions.completeSignIn({
    pendingSignInId: readCookie(request, signInCookie),
    callbackParameters: new URL(request.originalUrl, publicOrigin).searchParams,
    previousSessionId: readCookie(request, sessionCookie),
  });
  // An unknown sign-in keeps the pending sign-in cookie: a forged callback must not cancel a real sign-in.
  if (result.status !== 'unknownSignIn') response.clearCookie(signInCookie, cookieOptions);
  if (result.status !== 'signedIn') {
    response.redirect(303, `/?signIn=${result.status === 'unknownSignIn' ? 'failed' : result.status}`);
    return;
  }
  setCookie(response, sessionCookie, result.sessionId);
  response.redirect(303, '/');
});

app.post('/auth/logout', async (request, response) => {
  await sessions.signOut({ pendingSignInId: readCookie(request, signInCookie), sessionId: readCookie(request, sessionCookie) });
  response.clearCookie(sessionCookie, cookieOptions);
  response.clearCookie(signInCookie, cookieOptions);
  response.redirect(303, provider.buildLogoutUrl(`${publicOrigin}/`));
});

// A protected resource: answers only within a signed-in session.
app.get('/api/me', async (request, response) => {
  const result = await authorize(request, response);
  if (result.status === 'authorized') response.json(identityOf(result.session.identity));
  else response.status(result.status === 'providerUnavailable' ? 503 : 401).json({ error: result.status });
});

app.get('/', async (request, response) => {
  const result = await authorize(request, response);
  const notice = typeof request.query.signIn === 'string' ? `<p>Sign-in ended without a session: ${escape(request.query.signIn)}.</p>` : '';
  response.type('html').send(result.status === 'authorized'
    ? page(`<p>Signed in as <strong>${escape(displayName(result.session.identity))}</strong>.</p>
      <form method="post" action="/auth/logout"><button type="submit">Sign out</button></form>`)
    : page(`${notice}<p>You are not signed in.</p><p><a href="/auth/login">Sign in</a></p>`));
});

// Final error handler: log on the server, answer with the status only.
const answerErrors: ErrorRequestHandler = (error: unknown, request, response, _next) => {
  console.error(`${request.method} ${request.path} failed:`, error);
  const status = (error as { status?: unknown } | null)?.status;
  response.status(typeof status === 'number' && status >= 400 && status < 500 ? status : 500).end();
};
app.use(answerErrors);

app.listen(port, () => {
  console.log(`CEA starter ready — ${publicOrigin}`);
});

// ---- Views -------------------------------------------------------------------

function identityOf(identity: SessionIdentity): Record<string, string | null> {
  return { subject: identity.subject, email: identity.email ?? null, name: identity.name ?? null };
}

function displayName(identity: SessionIdentity): string {
  return identity.name ?? identity.email ?? identity.subject;
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function page(body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>CEA starter</title></head>
<body><h1>CEA starter</h1>${body}</body></html>`;
}
