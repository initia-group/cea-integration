# CEA reference application

A minimal, local-only web application that integrates with CEA like a real
third-party application. It demonstrates the
obligations of the [integration contract](../../docs/integration-contract.md)
through real browser flows: a public page, sign-in through Keycloak with
explicit application-registration confirmation, and an identity page whose
content only the backend releases.

It is not deployed anywhere and has no business roles. It uses only OIDC and
HTTP contracts: no CEA domain, application or persistence code, no CEA test
helper and no `@cea/keycloak` import (enforced by `npm run check:architecture`).

The CEA-specific relying-party logic (token validation, sign-in, sessions,
single-flight refresh, back-channel logout and the version-boundary rule) comes
from the TypeScript library
[`@initia-group/cea-relying-party`](../../packages/relying-party/README.md).
This application adds only the HTTP framework (Express), cookies, security
headers and views, and wires the library's PostgreSQL session store, replay
ledger and lock on its own Compose database ([storage](#storage)). Inside this
repository it runs the library from its TypeScript source through the export
condition `cea-source` (`node --conditions=cea-source --import tsx`, used by
its [commands](#commands), `npm run dev:example` and
[`cea-conformance.json`](cea-conformance.json)), so no build of the library is
needed.

## What it implements

| Area | Behavior |
| --- | --- |
| Sign-in | Confidential client, authorization code with PKCE (S256), `client_secret_basic`; `state` and `nonce` per sign-in, bound to the browser by a signed, HttpOnly login cookie and accepted once within 10 minutes |
| Callback | Rejects unknown, reused or expired `state` before contacting Keycloak; verifies ID-token signature (RS256), issuer, audience, expiry and nonce; verifies the access token's signature, issuer, audience, authorized party, type, expiry and subject. Expiry and issue times allow the configured [clock tolerance](#clock-tolerance). `access_denied` (declined registration or CEA denial) creates no session |
| Session | Tokens and the client secret stay on the backend; tokens and pending sign-ins are stored encrypted (AES-256-GCM) in PostgreSQL. The browser receives only the opaque, signed `__Host-cea_example_session` cookie: HttpOnly, Secure, SameSite=Lax, Path=/ |
| Protected resource | `GET /api/identity` checks the session and revalidates the access token on every request: `401 sessionRequired` without a session, `401 sessionExpired` when expired credentials cannot be refreshed or validation fails (the session ends and its cookie is cleared), `503 providerUnavailable` when the signing keys cannot be loaded |
| Refresh | At access-token expiry, exchange the backend refresh token with Keycloak, verify the returned ID/access tokens (including the original subject and central session), and retain the replacement refresh token. Concurrent requests share one authorization/refresh per local session; other sessions remain independent |
| Sign-out | `POST /auth/logout` ends the local session and clears cookies before client-directed RP-initiated provider logout; the browser confirms in Keycloak without receiving an ID token in the URL. If the provider is unavailable, the local session still stays ended |
| Back-channel logout | `POST /auth/backchannel-logout` accepts form-encoded `logout_token`; verifies RS256 signature, issuer, audience, the JOSE `typ` header when present (only `logout+jwt`), required logout event, iat/exp/jti, no nonce and sid/sub selection before mutating sessions. Invalid tokens return 400, unavailable signing keys 503; successful and repeated deliveries return 200 |
| CSRF | Except the signed server-to-server back-channel endpoint, every non-GET/HEAD/OPTIONS request needs `Origin: <public origin>` (by default `http://localhost:4100`) and `X-CEA-Example-CSRF: 1`, otherwise `403 csrfRejected` |
| Security headers | Every response carries a content security policy (same-origin scripts, connections and resources only; no framing, plugins or foreign form targets; inline styles allowed for Vite's development server), `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY`; `/auth/*` and `/api/*` are `Cache-Control: no-store`. With an `https` public origin it also sends `Strict-Transport-Security: max-age=31536000` |
| Frontend | `/` (public) and `/identity`, built from plain React elements and the application's own stylesheet ([`src/web/styles.css`](src/web/styles.css)) without a component library; routing selects a view, the backend decides what it shows |

A failed refresh, provider outage or lost response ends the local session with
`401 sessionExpired`, even if the provider may already have rotated its token.
The backend never retries those credentials: sign in again after recovery.
No protected request uses an expired access token, and only successful refresh
extends access. While an issued token remains valid (at most five minutes),
access is not promised to stop immediately after a CEA decision.

CEA blocks, application disabling and account deactivation prevent provider
refresh independently of asynchronous logout delivery. The consumer keeps the
ID token's access, availability and account versions with each local session.
A validated logout addresses `sid` when present, otherwise `sub`. Every supplied
`cea_<kind>_version_boundary` must find an older or missing local version before
that addressed session ends. No boundaries means ordinary logout ends every
addressed session. This preserves a new session created after restoration even
if the central `sid` is reused. Repeated token IDs are acknowledged without
applying their effects again until token expiry; failed delivery can be retried.
Verified logout tokens stay in the PostgreSQL replay ledger until token
expiry, so a callback or refresh started before delivery cannot resurrect an
addressed old-version session, also on another instance or after a restart. Newer restored sessions remain allowed. Local Sign out also cancels this
browser's pending or already-exchanging login transaction before clearing its
cookies; this protection does not depend on provider logout delivery.

Sessions, the replay ledger of delivery IDs and the refresh lock live in
PostgreSQL (the library's `@initia-group/cea-relying-party/postgres`
implementations): they survive a restart and are shared by every instance on
the same database, and the refresh lock serializes refreshes across them.
With the stable cookie-signing secret, a signed-in user stays signed in when
the application restarts. The
HTTP tests keep the library's development in-memory storage, because they test
behavior, not storage. No broader revocation guarantee is introduced for
already issued access tokens. A browser page rechecks its
identity on navigation; an idle rendered page is not pushed a logout message.

Native central logout and password-reset/change logout use the same guarded
HTTP loopback transport as CEA invalidation for normally provisioned managed
clients. With the development realm opt-in, the extension maps the configured
`localhost` or `127.0.0.1` callback to the Docker host at delivery time. The
stored callback URL stays unchanged; no manual Keycloak client edit is needed.
Without that opt-in, and for HTTPS or non-managed clients, Keycloak retains
its native logout behavior. The Sign out action also ends its own local session
before provider logout.

Known local limitations: the `__Host-` cookies are `Secure` on
`http://localhost`, which Chromium and Firefox accept; Safari may refuse them,
so use Chromium or Firefox (verified with Chromium). One sign-in can be pending
per browser: starting a second sign-in in another tab before finishing the
first makes the first one end with “Sign-in could not be completed”.

### Clock tolerance

Token checks accept a difference of up to 30 seconds between the clocks of the
identity provider and the backend (technical choice of 2026-12-16): an `exp`
up to 30 seconds in the past and a logout token's `iat` up to 30 seconds in the
future are still accepted. The
[integration contract](../../docs/integration-contract.md#tokens-and-claims)
(`CEA-TOKEN-04`) permits a small tolerance without fixing its maximum. The
tolerance never extends a local session: access through a session still ends
at the access token's `exp` unless a refresh succeeds (`CEA-SESSION-01`).
Change it with `CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS` (0 to 300).

### Logout token type

Keycloak 26.8 encodes every logout token, its native back-channel logout and
the CEA extension's invalidation delivery alike, with the JOSE header
`typ: logout+jwt` (OpenID Connect Back-Channel Logout 1.0, section 2.4). The
backend rejects a logout token with any other `typ` and still accepts one
without `typ`.

## Storage

The reference application always uses the library's PostgreSQL storage, as
the [library README](../../packages/relying-party/README.md#postgresql)
describes it, with its own `pg` pool:

- **Database.** [`compose.yaml`](compose.yaml) runs PostgreSQL 18 on
  `127.0.0.1:54331` only, in the Compose project `cea-example` with its own
  volume, so that it collides neither with CEA's local PostgreSQL (54329) nor
  with the starter (54330). `CEA_EXAMPLE_DATABASE_URL` defaults to this
  database; set it to use another PostgreSQL database instead, and the
  development command then starts no Compose database. The development
  command never stops another process on the database port: if anything other
  than this project's container holds it, it fails with guidance; choose
  another port with `CEA_EXAMPLE_POSTGRES_PORT`. The server's own port
  (`CEA_EXAMPLE_PORT`) is freed before `npm run dev` and `npm start` bind it,
  as in CEA's development commands.
- **Migrations.** `npm run migrate` applies the library's missing migrations
  (`migratePostgresStorage`) and reports their IDs. The development command
  runs it before the server; the start command never migrates, as in
  production, where the migrate step runs before the new version starts.
- **Encryption key.** `CEA_EXAMPLE_SESSION_ENCRYPTION_KEY` (32 bytes, base64)
  encrypts tokens and pending sign-ins at rest. When it is not set, the
  development command generates a random key once, writes it into the
  untracked `.env` at the root of the repository and reports that it did;
  keep it, because stored sessions stay readable only with it. In production
  the key comes from the deployment's secret storage, never from a generated
  file. To rotate it, make the new key `CEA_EXAMPLE_SESSION_ENCRYPTION_KEY`,
  list the old one in `CEA_EXAMPLE_SESSION_ENCRYPTION_KEY_PREVIOUS` (it then
  only decrypts) and remove it once every session written with it has been
  refreshed, ended or expired.
- **Cookie-signing secret.** `CEA_EXAMPLE_COOKIE_SECRET` (32 bytes, base64)
  signs the session and login cookies, so that a cookie stays valid as long as
  its stored session, across restarts and on every instance. Like the
  encryption key, the development command generates it once into the root
  `.env` when it is not set and reports that it did; in production it comes
  from the deployment's secret storage and is the same for all instances.
  Changing it signs every user out.
- **Purge.** The running application removes expired pending sign-ins, ended
  sessions and logout tokens past their retention every 10 minutes
  (`purgeExpiredPostgresStorage`).

## Configuration

Register the application through CEA; nothing is installed in Keycloak by hand.

1. Start the environment: `npm run dev` (see the
   root README (`README.md#environment-lifecycle-and-persistence` in the CEA repository)).
2. In the management UI (`http://localhost:5173`), sign in as an application
   owner, for example `user@cea.local`, choose **Register application** and
   enter:

   | Field | Value |
   | --- | --- |
   | Application ID / Name | your choice, for example `reference-demo` / `Reference demo` |
   | Client type | Confidential |
   | Redirect URIs | `http://localhost:4100/auth/callback` |
   | Post-logout redirect URIs | `http://localhost:4100/` |
   | Back-channel logout URL | `http://localhost:4100/auth/backchannel-logout` (accepted only through the development loopback allowance) |

3. A platform administrator (`admin@cea.local`) approves it. Wait until
   technical activation shows **Active**.
4. As the owner, choose **Generate client secret** and copy the secret; it is
   shown once.
5. Configure the reference application in the shell or in the untracked root
   `.env`:

   | Variable | Value |
   | --- | --- |
   | `CEA_EXAMPLE_CLIENT_ID` | the application's client ID shown by CEA, `app-<application ID>` |
   | `CEA_EXAMPLE_CLIENT_SECRET` | the owner-generated secret |
   | `CEA_EXAMPLE_ISSUER` | optional; the issuer shown by CEA. Defaults to `http://localhost:${CEA_KEYCLOAK_PORT:-58080}/realms/cea` |
   | `CEA_EXAMPLE_PORT` | optional; the port the server listens on, on `127.0.0.1` only. Defaults to `4100` |
   | `CEA_EXAMPLE_PUBLIC_ORIGIN` | optional; the origin the browser uses, for example behind a TLS-terminating proxy. Defaults to `http://localhost:<CEA_EXAMPLE_PORT>` |
   | `CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS` | optional; see [clock tolerance](#clock-tolerance). Defaults to `30` |
   | `CEA_EXAMPLE_SIGN_IN_LIFETIME_SECONDS` | optional; how long a started sign-in can complete (1 to 3600). Defaults to `600`; the conformance configuration sets `10`, so that the conformance test can observe an expired sign-in |
   | `CEA_EXAMPLE_SESSION_ENCRYPTION_KEY` | 32 bytes, base64; the development command generates it once into the root `.env` (see [storage](#storage)) |
   | `CEA_EXAMPLE_SESSION_ENCRYPTION_KEY_PREVIOUS` | optional; previous keys during a rotation, base64, separated by commas |
   | `CEA_EXAMPLE_COOKIE_SECRET` | 32 bytes, base64; signs the cookies. The development command generates it once into the root `.env` (see [storage](#storage)) |
   | `CEA_EXAMPLE_DATABASE_URL` | optional; the PostgreSQL database. Defaults to the Compose database `postgresql://cea_example:cea_example@127.0.0.1:54331/cea_example` |
   | `CEA_EXAMPLE_POSTGRES_PORT` | optional; the port of the Compose database, also in the default database URL. Defaults to `54331`; the acceptance tests isolate it with `CEA_EXAMPLE_COMPOSE_PROJECT` |

   The issuer and the public origin must use `https`, or `http` on a loopback
   host. The public origin is a bare origin without path; the redirect URI is
   `<public origin>/auth/callback`, the post-logout redirect URI
   `<public origin>/`. Open the application under exactly this origin so the
   `__Host-` cookies and the registered callback match. `npm run dev:example`
   and `npm run dev:status` follow `CEA_EXAMPLE_PORT` and
   `CEA_EXAMPLE_PUBLIC_ORIGIN`; the walkthrough and `npm run test:dev:example`
   use the defaults.

## Production checklist

The reference application stays local-only. Sessions, the replay ledger, the
refresh lock and the encryption of tokens at rest already come from the
library's PostgreSQL storage ([storage](#storage)); run the migrate command as
a separate step of the deployment. The remaining shortcuts keep the
demonstration small; an application built from it replaces each of them before
production. The identifiers refer to the
[integration contract](../../docs/integration-contract.md#obligation-index).

| Demo shortcut | Production replacement | Obligations |
| --- | --- | --- |
| The development command generates the cookie-signing secret `CEA_EXAMPLE_COOKIE_SECRET` into `.env` | Provide it from the deployment's secret storage, the same for all instances. General web practice; no contract obligation | — |
| One pending sign-in per browser; a second tab cancels the first | Pending sign-ins keyed by their `state`, each bound to the browser, accepted once and expiring | `CEA-SIGNIN-03` |
| The client secret comes from the shell or `.env`; the development command generates the encryption key into `.env` | Keep the client secret and the encryption key in the deployment's secret storage; replace the client secret in every environment after rotation and rotate the encryption key with a previous key ([storage](#storage)) | `CEA-SECRET-02` |
| Vite's development server serves the frontend, which needs inline styles in the content security policy | A static production build served without inline styles or scripts, so the policy can drop `'unsafe-inline'`. General web practice; no contract obligation | — |
| A final error handler logs each error on the server and answers with the status only (400 without body for a malformed back-channel logout, otherwise `{ "error": "badRequest" }` or `{ "error": "internalError" }`); the process runs without `NODE_ENV` | Keep a final error handler that never sends stack traces or server paths, and run with `NODE_ENV=production` so that Express and its middleware omit error details too. General web practice; no contract obligation | — |
| Plain `http` on loopback for issuer, redirect URIs and the development back-channel loopback allowance; the server listens on `127.0.0.1` without TLS | The `https` issuer shown by CEA, `https` redirect and post-logout redirect URIs, a publicly reachable `https` back-channel logout URL with a DNS host that answers within 2 seconds, TLS in front of the server with an `https` `CEA_EXAMPLE_PUBLIC_ORIGIN` (which enables HSTS) | `CEA-DISC-01`, `CEA-CFG-02`, `CEA-CFG-03`, `CEA-LOGOUT-01` |

## Commands

In `apps/example` (all three load the root `.env` when it exists):

| Command | Behavior |
| --- | --- |
| `npm run dev` | The development command: generates the encryption key and the cookie-signing secret once when they are not set, starts the Compose database and waits until it is healthy (not when `CEA_EXAMPLE_DATABASE_URL` is set), runs the migrate step and starts the server |
| `npm start` | Starts only the server, as in production: no database, no migration |
| `npm run migrate` | Applies the library's missing migrations to the database and reports them |

`npm run dev` and `npm run migrate` leave the Compose database running; stop it
with `docker compose down` in `apps/example` (its volume is kept).

In the CEA repository root:

| Command | Behavior |
| --- | --- |
| `npm run dev:example` | Runs the development command in the foreground on `http://localhost:4100` (or the configured port and origin) against the running environment, including the reference application's own Compose database and migrations. Missing configuration, an issuer that differs from its discovery document or an unreachable issuer fails with guidance. `npm run dev` never starts it |
| `npm run dev:status` | Also reports the reference application: `not started (optional …)`, `starting`, `ready`, `degraded` (its supervisor runs but the server does not answer), `stopping`, `unreachable` (its supervisor cannot be contacted) or `ready (not started by npm run dev:example)` for a foreign listener on port 4100. Its absence never makes the environment unready |
| `npm run dev:down` | Stops a running reference application first, then the environment |
| Ctrl+C | Stops only the reference application |

## Tests

- `npm test -- --project=@cea/example`: backend HTTP tests, on the library's
  development in-memory storage, against a local OIDC issuer with real RS256 signatures (invalid state, replay, expiry,
  clock skew inside and outside the tolerance, foreign signature, issuer,
  audience, nonce, subject, CSRF, cookie attributes, security headers,
  malformed requests without stack traces, logout token type, logout selection, all three invalidation boundaries, missing
  versions, repeated deliveries and refresh/logout concurrency) and page-state tests.
- `npm run test:postgres -- --project=@initia-group/cea-conformance:postgres`
  (part of `npm run test:postgres`; Docker required): runs the
  [conformance test](../../packages/conformance/src) against this
  application, started from [`cea-conformance.json`](cea-conformance.json)
  with its development command, so on its Compose database, on a free port
  against the built-in test issuer; every check must pass. `npm test` does
  not run it and needs no Docker.
  The configuration maps the test issuer and client to `CEA_EXAMPLE_ISSUER`,
  `CEA_EXAMPLE_CLIENT_ID` and `CEA_EXAMPLE_CLIENT_SECRET`.
- `npm run test:dev:example`: isolated live acceptance with real Keycloak,
  CEA, provisioning and Chromium (Docker, free ports 3000/4100/5173 and the
  Playwright Chromium browser required). Evidence (`docs/archive/local-reference-application-evidence.md` in the CEA repository).
- `npm run test:dev:acceptance:full`: the complete connected full-environment
  acceptance, including mails, pending work across restart, repeated shutdown
  and the PostgreSQL and Keycloak suites; `npm run test:dev:acceptance` runs
  the journey alone (evidence (`docs/archive/local-environment-acceptance-evidence.md` in the CEA repository)).

## Local account and mail walkthrough

Use the normally submitted, approved and technically activated application above.
Keep both `npm run dev` and `npm run dev:example` running. Open the Mailpit URL
printed by `dev`/`dev:status` (default `http://localhost:58026`). These are central
CEA account messages; application registration is a separate step, named for the
application on its confirmation page.

1. In a fresh browser session, open `http://localhost:4100`, choose **Sign in**,
   then **Create account**. Enter a new username, email address, first and last
   name. No password is chosen until the email address is verified.
2. The verification page names the address and offers **Resend verification
   e-mail**. Protected `GET /api/identity` still returns 401. In Mailpit open the
   actual **Verify e-mail** message. Inspect its CEA heading, recipient, action,
   one-use/expiry wording and fallback link at desktop and mobile widths. Follow
   **Verify e-mail address** in that message, using the registration browser.
3. Choose and confirm a password. On **Register for [application name]**, check
   the application/account context and choose **Register**. Only then should the
   example show the verified email, client ID and issuer on its protected page.
4. In a fresh browser session choose **Sign in → Forgot password?**, enter the
   same username/email and choose **Send reset link**. The success response must
   not reveal whether an account exists. In Mailpit open **Reset password**,
   inspect the wording and follow its actual **Choose a new password** link.
   Try mismatched confirmation, correct it and finish. The completion page offers
   **Back to sign-in**; start a fresh example sign-in to prove the old password
   fails and the new password works. Inspect the resulting **Your CEA password
   was changed** message, including the recovery instructions and session wording.
5. With that same account, sign in at `http://localhost:5173`, use **Change
   password** in the account controls and complete the existing Keycloak form.
   Inspect the newly delivered password-change notification in Mailpit. In a
   fresh browser sign in to the example with the changed password.
6. Reopen the already-used reset link in a separate tab. It must not show a new
   password form. Inspect its visible error/recovery action. Also review field
   errors, reset completion, sign-in failure and application-registration pages
   at 1280px and 390px, including keyboard focus and horizontal overflow.

Mailpit is local-only and stores no persistent inbox in this setup. Current
messages may disappear when Mailpit stops; screenshots saved by acceptance remain.
Do not treat SMTP delivery or a Mailpit API response alone as visual review.

`npm run test:dev:account-mails` repeats this scenario with real Chromium,
Keycloak, PostgreSQL, CEA and its provisioning worker on a unique disposable
Compose project, volume, image and infrastructure ports. Like `test:dev:example`,
it requires Docker, installed Playwright Chromium and free ports 3000/4100/5173.
It neither uses nor changes the persistent developer Compose project. The terminal
prints an evidence directory containing actual Mailpit/Keycloak screenshots and
an HTML gallery. Backup action URLs are masked in screenshots only; the original
mail and the followed links are unchanged. No raw action tokens or passwords are
written into the gallery or its metadata.

For live review, run `CEA_ACCOUNT_REVIEW_HOLD=1 npm run test:dev:account-mails`.
The script pauses after the completed flows for up to 20 minutes and prints an
`account-mails/release` path. Open the live Mailpit URLs from `review.json`, then
create that release file to allow bounded cleanup. The gallery remains available
after cleanup. To also run the existing provider acceptance before cleanup, set
`CEA_ACCOUNT_KEYCLOAK_ACCEPTANCE=1`; that suite mutates the disposable realm and
inbox, so it runs only after the visual-review hold is released.
