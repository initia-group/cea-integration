# @initia-group/cea-relying-party

CEA-specific relying-party logic for TypeScript backends of applications
integrated with CEA. It implements the consumer obligations of the
CEA integration contract (version 0.1.0, shipped with the package as
`dist/integration-contract.md`)
that are specific to CEA, so that they are not rewritten by hand: token
validation with clock tolerance, the version-boundary rule of back-channel
logout, replay-safe logout handling and single-flight refresh with rotation.

The library is framework-agnostic: it knows no HTTP framework, cookies or
views. Your application maps requests and cookies to its calls and its results
to responses. Storage, replay protection and locking sit behind replaceable
interfaces. The reference application of the CEA repository (`apps/example`)
is a complete Express example.

It uses only CEA's public OIDC and HTTP contracts. Confidential clients only
(`client_secret_basic`); a public client follows the contract with its own OIDC
library.

```sh
npm install @initia-group/cea-relying-party
```

Node.js 22.12 or later on macOS or Linux; this version does not support Windows.

The package is ESM only. CommonJS code loads it with `require()` on Node.js
22.12 or later. TypeScript needs `moduleResolution` `node16`, `nodenext` or
`bundler`; `node10` does not find its types.

## Usage

```ts
import {
  createDevelopmentMemoryLock, createDevelopmentMemoryReplayLedger, createDevelopmentMemorySessionStore,
  createSessionCoordinator, discoverCeaProvider,
} from '@initia-group/cea-relying-party';

const provider = await discoverCeaProvider({
  issuer: process.env.CEA_ISSUER!, // the exact issuer CEA shows
  clientId: process.env.CEA_CLIENT_ID!,
  clientSecret: process.env.CEA_CLIENT_SECRET!, // from backend secret storage
});
const sessions = createSessionCoordinator({
  provider,
  redirectUri: 'https://app.example.com/auth/callback',
  // Development only: replace all three in production (see below).
  sessions: createDevelopmentMemorySessionStore(),
  replayLedger: createDevelopmentMemoryReplayLedger(),
  lock: createDevelopmentMemoryLock(),
});
```

| Route of your application | Library call | Response |
| --- | --- | --- |
| `GET /auth/login` | `sessions.startSignIn()` | Bind `pendingSignInId` to the browser (signed, HttpOnly cookie, `lifetimeMs`) and redirect to `authorizationUrl`; `unavailable` → error page |
| `GET /auth/callback` | `sessions.completeSignIn({ pendingSignInId, callbackParameters, previousSessionId })` | `signedIn` → set the session cookie to `sessionId`; `unknownSignIn` → error page, keep the pending sign-in cookie; `accessDenied`, `failed`, `unavailable` → error page, no session |
| Every protected request | `sessions.authorize(sessionId)` | `authorized` → serve with `session.identity`; `sessionRequired` / `sessionExpired` → 401 (clear the cookie on `sessionExpired`); `providerUnavailable` → 503 |
| `POST /auth/logout` | `sessions.signOut({ pendingSignInId, sessionId })`, then `provider.buildLogoutUrl(postLogoutRedirectUri)` | Clear the cookies and redirect to the provider logout |
| `POST /auth/backchannel-logout` (form `logout_token`, no cookies, no CSRF) | `sessions.receiveLogoutToken(token)` | `applied` → 200, `invalid` → 400, `unavailable` → 503 |

## Public API and obligations

Identifiers refer to the obligation index of the integration contract
(`dist/integration-contract.md`).

| API | Purpose | Obligations |
| --- | --- | --- |
| `discoverCeaProvider(settings)` | Discovers the exact issuer, loads its signing keys, signs in with authorization code, PKCE `S256`, `state` and `nonce`, exchanges and validates tokens, refreshes with rotation. A token naming a key ID the cached key set lacks reloads the key set once 5 seconds have passed since the last fetch, so rotated keys are accepted. Throws `ProviderConfigurationError` when the issuer is neither `https` nor `http` on a loopback host or the discovery document names another issuer (fix the configuration), and `ProviderUnavailableError` when discovery fails on the network, times out or gets a non-2xx answer (retry later) | `CEA-DISC-01`, `CEA-DISC-02`, `CEA-SIGNIN-01` to `-03`, `CEA-TOKEN-06`, `CEA-REFRESH-02` |
| `createTokenValidator({ issuer, clientId, keys, clockToleranceSeconds })` | `validateAccessToken`: RS256 signature, issuer, `aud` contains and `azp` equals the client ID, expiry, `typ` `Bearer`. `validateIdToken`: signature, issuer, `aud` is the client ID, expiry, expected `nonce` or subject; returns the identity a session keeps. `validateLogoutToken`: signature, issuer, audience, `iat`, `exp`, `jti`, event, `sid` or `sub`, no `nonce`, positive boundaries and, when present, the JOSE `typ` header `logout+jwt`; the returned target's `retainUntil` is `exp` plus the clock tolerance | `CEA-TOKEN-01` to `-06`, `CEA-SESSION-02`, `CEA-LOGOUT-02` |
| `defaultClockToleranceSeconds` (30) | Tolerated clock skew for `exp`, `nbf` and `iat`; configurable. It never extends a session beyond the access token's `exp` | `CEA-TOKEN-04`, `CEA-SESSION-01` |
| `logoutEndsSession(target, identity)` | The version-boundary rule as a pure function: addressed by `sid`, otherwise `sub`; every boundary must find an older or missing version; no boundaries ends every addressed session | `CEA-LOGOUT-03`, `CEA-LOGOUT-04` |
| `createSessionCoordinator(settings)` | Sign-in, authorization of requests, local sign-out and back-channel logout over the interfaces below | `CEA-SIGNIN-03`, `CEA-DENY-01`, `CEA-DENY-02`, `CEA-SESSION-01`, `CEA-REFRESH-01` to `-03`, `CEA-LOGOUT-05` to `-07` |
| `SessionStore`, `ReplayLedger`, `Lock` | Replaceable storage, replay-protection and locking interfaces | see below |
| `createDevelopmentMemorySessionStore`, `createDevelopmentMemoryReplayLedger`, `createDevelopmentMemoryLock` | In-memory implementations for **development only** | — |
| `@initia-group/cea-relying-party/postgres` | PostgreSQL implementations of the three interfaces for production (see [Production](#production)) | see below |

Behavior of the coordinator:

- **Sign-in.** An unknown, reused or expired `state` never reaches the token
  endpoint, and a forged `state` leaves the pending sign-in usable. Any
  authorization error, including `access_denied`, and any failed exchange or
  validation create no session. A sign-in cancelled by local sign-out while
  its exchange runs creates no session.
- **Authorization.** Every call revalidates the access token. At its `exp` the
  session is refreshed once, under the session's lock: concurrent requests of
  the same session wait and use the result instead of presenting the refresh
  token again; other sessions stay independent. The rotated refresh token
  replaces the old one, the refreshed ID token must keep the session's `sub`
  and `sid`, and any failure, including a lost response, ends the session
  without retrying.
- **Back-channel logout.** A validated token is recorded in the replay ledger
  before sessions change and retained until its `exp` plus the clock
  tolerance (`retainUntil`), because it is accepted up to then; a repeated
  `jti` is acknowledged without applying it again. The addressed sessions end under `logoutEndsSession`. Every session a
  sign-in or refresh stores afterwards is checked against the recorded tokens,
  so a running sign-in or refresh cannot resurrect a logged-out session.
  `applied` is returned only after the effect is stored; answer `unavailable`
  (signing keys not loadable) with a status other than 200 or 204 so that CEA
  retries.

## Production

The development implementations keep everything in one process's memory: a
restart ends every session and forgets every logout token, and several
instances share nothing. Replace them. With PostgreSQL, use the ready
implementations of the library; for any other store, implement the
interfaces to the requirements below.

### PostgreSQL

The export path `@initia-group/cea-relying-party/postgres` holds PostgreSQL
implementations of all three interfaces. It works with the application's own
[`pg`](https://www.npmjs.com/package/pg) pool. `pg` is an optional peer
dependency: install it only when you use this export (`npm install pg`); the
main export never loads it.

```ts
import pg from 'pg';
import {
  createPostgresLock, createPostgresReplayLedger, createPostgresSessionStore, migratePostgresStorage,
  purgeExpiredPostgresStorage,
} from '@initia-group/cea-relying-party/postgres';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
// In the application's migrate step, before the new version starts:
await migratePostgresStorage({ pool });
const sessions = createSessionCoordinator({
  provider,
  redirectUri: 'https://app.example.com/auth/callback',
  sessions: createPostgresSessionStore({
    pool,
    encryptionKeys: {
      current: Buffer.from(process.env.SESSION_ENCRYPTION_KEY!, 'base64'), // 32 bytes from secret storage
      // previous: [Buffer.from(process.env.SESSION_ENCRYPTION_KEY_PREVIOUS!, 'base64')], // during a rotation
    },
  }),
  replayLedger: createPostgresReplayLedger({ pool }),
  lock: createPostgresLock({ pool }),
});
// Whenever the application chooses, for example every 10 minutes on one instance:
setInterval(() => void purgeExpiredPostgresStorage({ pool, now: Date.now() }), 10 * 60 * 1_000);
```

- **Migrations.** The tables (`cea_relying_party_pending_sign_ins`,
  `cea_relying_party_sessions`, `cea_relying_party_logout_tokens`) come with
  versioned, forward-only migrations. `migratePostgresStorage({ pool })`
  applies the missing ones and returns their IDs (`applied`); the library
  changes the database only in this call. Run it as a separate migrate step
  of your deployment, before the new version starts; after raising the
  package version, the same step brings the tables up to date. An advisory
  lock makes calls from several instances at the same time safe, and each
  migration runs in its own transaction. The applied migrations are recorded
  with the SHA-256 of their SQL in the table `cea_relying_party_migrations`;
  if an applied migration differs from the one of the installed package, the
  call fails and changes nothing. All tables follow the pool's `search_path`.
- **Own migration tool.** `postgresStorageMigrations` lists the migrations
  in order, each with a stable `id` and its `sql`; add them to your tool
  instead of calling `migratePostgresStorage`. Never edit an applied one.
- **Upgrade from 0.3.0.** If you created the tables from
  `postgresStorageTablesSql`, call `migratePostgresStorage` as above: when it
  finds the three tables but no `cea_relying_party_migrations`, it records the
  first migration (`0001-create-storage-tables`, the tables of 0.3.0) as
  applied and continues with the rest. With your own migration tool, mark
  that migration as applied there instead. `postgresStorageTablesSql` still
  holds the tables of 0.3.0 but is deprecated and goes away in the next major
  version.
- **Encryption at rest.** Pending sign-ins (`state`, `nonce`, PKCE verifier)
  and sessions (tokens and identity) are stored with AES-256-GCM, bound to
  their row. `sub` and `sid` stay readable, because back-channel logout
  addresses sessions by them. `current` encrypts everything written;
  `previous` keys only decrypt. To rotate, make the new key current, pass the
  old one as previous, and drop it once every session written with it has
  been refreshed, ended or expired. An entry that no configured key decrypts
  makes the call fail.
- **Atomicity.** Every operation is one statement: `replaceSession` is a
  compare-and-set on a random revision, `record` accepts a `jti` once, and a
  pending sign-in is claimed once.
- **Lock.** A PostgreSQL advisory lock, so it works across every process
  that shares the database. It holds one pool connection only while the task
  runs; a waiting caller holds none and tries again after a short interval
  (`retryIntervalMs`, default 50 ms). If a process dies, PostgreSQL releases
  its locks with the connection.
- **Purge.** `purgeExpiredPostgresStorage({ pool, now })` removes expired
  pending sign-ins, ended sessions whose `ended` reporting is over and logout
  tokens past their `retainUntil`, and returns how many of each. The library
  never purges on its own; calls from several instances are safe.

### Other stores

| Interface | Production requirement | Obligations |
| --- | --- | --- |
| `SessionStore` | Durable and shared by all instances; atomic per key; `replaceSession` as compare-and-set on the revision; `findSessions` by `sid` and by `sub`; tokens encrypted at rest and never sent to the browser | `CEA-SESSION-02`, `CEA-LOGOUT-03`, `CEA-SECRET-01` |
| `ReplayLedger` | Durable and shared; `record` atomic per `jti`; tokens kept at least until their `retainUntil` (`exp` plus the clock tolerance) | `CEA-LOGOUT-05`, `CEA-LOGOUT-06`, `CEA-LOGOUT-07` |
| `Lock` | A distributed lock per session ID across all instances | `CEA-REFRESH-01` |

### Beyond storage

Beyond these interfaces, an application replaces these demo shortcuts of the
reference application before production:

- **Cookie-signing secret:** a stable key from secret storage, shared by all
  instances and rotatable with an overlap period instead of a random
  per-process secret.
- **Pending sign-ins:** keyed by their `state`, each bound to the browser,
  accepted once and expiring, instead of one pending sign-in per browser
  (`CEA-SIGNIN-03`).
- **Secrets:** tokens never sent to the browser and, with another store
  than PostgreSQL, encrypted at rest; the client secret and the PostgreSQL
  encryption key in the deployment's secret storage, the client secret
  replaced in every environment after rotation (`CEA-SECRET-01`,
  `CEA-SECRET-02`).
- **Frontend:** a static production build served without inline styles or
  scripts, so that the content security policy can drop `'unsafe-inline'`.
- **Errors:** a final error handler that logs the error on the server and
  answers with the status only, never with a stack trace or server path (the
  back-channel logout endpoint answers 400 for a malformed body), and
  `NODE_ENV=production` so that the framework omits error details too.
- **TLS:** the `https` issuer shown by CEA, `https` redirect and post-logout
  redirect URIs, a publicly reachable `https` back-channel logout URL whose
  host answers within 2 seconds, and TLS in front of the server
  (`CEA-DISC-01`, `CEA-CFG-02`, `CEA-CFG-03`, `CEA-LOGOUT-01`).

## Development in this repository

Published builds export `dist/`; inside the repository the export condition
`cea-source` resolves the package to its TypeScript source. The release drops
this repository-only condition from the published manifest
(`docs/releasing-npm-packages.md`). Consumers in the
repository run with `node --conditions=cea-source` and type-check with
`customConditions: ["cea-source"]`.

```sh
npm run build --workspace @initia-group/cea-relying-party   # dist/
npm test -- --project=@initia-group/cea-relying-party
npm run test:postgres -- --project=@initia-group/cea-relying-party:postgres   # needs npm run db:up
```

One storage contract suite (`src/testing/storage-contract.ts`) runs against
the development and the PostgreSQL implementations.

## License

MIT
