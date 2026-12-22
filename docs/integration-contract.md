# CEA integration contract

Contract version: **0.1.0** (2026-12-16)

This contract states what an integrated application relies on and must do when
CEA authenticates its users. It describes the consumer side only: what CEA's
identity provider offers at its public OIDC interface, what CEA guarantees and
which obligations the application has to meet. How CEA and its Keycloak
extension implement their side is specified in the
Keycloak specification (`docs/specs/keycloak-identity-provider.md` in the CEA repository) and is not part
of this contract.

The contract is the single source of the obligations. Conformance checks, MCP
guidance and the relying-party library reference the obligation identifiers
below (specification (`docs/specs/third-party-integration-mcp.md#integration-contract` in the CEA repository)).
The [reference application](../apps/example/README.md) shows one TypeScript
implementation of the confidential-client profile.

Keywords: **must** and **must not** are obligations that a conforming
application meets; **should** is a recommendation; sentences without these
keywords describe what CEA provides.

## Versioning

Decided by the product owner on 2026-12-16
(specification (`docs/specs/third-party-integration-mcp.md#product-decisions-2026-12-16` in the CEA repository)):

- The contract stays at `0.x` until the first external release and follows
  semantic versioning afterwards.
- Adding optional claims, fields or obligations that existing conforming
  applications already meet increases the minor version.
- Removing or changing a claim, endpoint or obligation increases the major
  version. After the first external release a major change comes with a
  transition period in which CEA serves both forms; its length is decided with
  the first external integrations.
- Obligation identifiers are stable. An identifier is never reused for a
  different obligation; a removed obligation keeps its identifier retired.
- The MCP server and the conformance test each state the contract version they
  implement.

| Version | Date | Change |
| --- | --- | --- |
| 0.1.0 | 2026-12-16 | First version; completed before its first release with the logout token's `typ` header and payload claim, the `account` audience of access tokens and the response modes the conformance test covers |

## Obligation index

Identifiers have the form `CEA-<AREA>-<NN>`. Each row's identifier is the
reference for conformance checks and guidance; the linked section holds the
normative text. *Both* means confidential and public clients.

| ID | Title | Applies to |
| --- | --- | --- |
| `CEA-DISC-01` | Configure the exact issuer and use its discovery document | Both |
| `CEA-DISC-02` | Load signing keys from the discovered key set | Both |
| `CEA-CFG-01` | Choose the client type deliberately; it is fixed once provisioning starts | Both |
| `CEA-CFG-02` | Register exact browser redirect URIs | Both |
| `CEA-CFG-03` | Register a public `https` back-channel logout URL | Confidential |
| `CEA-CFG-04` | Register web origins only for public clients | Both |
| `CEA-SECRET-01` | Keep the client secret in backend secret storage | Confidential |
| `CEA-SECRET-02` | Replace a rotated secret in every environment | Confidential |
| `CEA-SIGNIN-01` | Use only the authorization-code flow | Both |
| `CEA-SIGNIN-02` | Use PKCE with `S256` | Both (mandatory for public) |
| `CEA-SIGNIN-03` | Bind `state` and `nonce` to the sign-in and accept each response once | Both |
| `CEA-DENY-01` | Create no session on `access_denied` or any other authorization error | Both |
| `CEA-DENY-02` | Create no session when the code exchange fails | Both |
| `CEA-TOKEN-01` | Verify the token signature | Both |
| `CEA-TOKEN-02` | Verify the issuer | Both |
| `CEA-TOKEN-03` | Verify audience and authorized party | Both |
| `CEA-TOKEN-04` | Reject expired tokens | Both |
| `CEA-TOKEN-05` | Accept only access tokens as bearer credentials | Both |
| `CEA-TOKEN-06` | Validate the ID token | Both |
| `CEA-SESSION-01` | Do not extend a session beyond the access token without a successful refresh | Both |
| `CEA-SESSION-02` | Keep `sub`, `sid` and the CEA version claims with each local session | Confidential |
| `CEA-REFRESH-01` | Serialize refreshes per session | Both |
| `CEA-REFRESH-02` | Replace the refresh token with the rotated one | Both |
| `CEA-REFRESH-03` | End the local session when a refresh fails | Both |
| `CEA-LOGOUT-01` | Receive logout tokens at the registered endpoint | Confidential |
| `CEA-LOGOUT-02` | Validate every logout token before changing sessions | Confidential |
| `CEA-LOGOUT-03` | Address sessions by `sid`, otherwise by `sub` | Confidential |
| `CEA-LOGOUT-04` | Apply the version boundaries | Confidential |
| `CEA-LOGOUT-05` | Process repeated logout tokens idempotently | Confidential |
| `CEA-LOGOUT-06` | Acknowledge a logout only after applying it | Confidential |
| `CEA-LOGOUT-07` | Do not let a running sign-in or refresh resurrect a logged-out session | Confidential |

## Endpoints and discovery

CEA's identity provider is an OpenID Connect provider. Each CEA installation
has one issuer; the production pilot's issuer is
`https://login.initia.group/realms/cea`. CEA shows the issuer and the client ID
to the application owner once the application is technically active. All
endpoints (authorization, token, end session, key set) are published in the
discovery document `<issuer>/.well-known/openid-configuration`.

- **`CEA-DISC-01`** The application must be configured with the exact issuer
  and must take every endpoint from the discovery document. It must reject a
  discovery document whose `issuer` differs from the configured issuer, and it
  must not use endpoints that are not `https`. Plain `http` is acceptable only
  for a loopback issuer in local development.
- **`CEA-DISC-02`** The application must verify signatures with the keys of
  the discovered `jwks_uri` and must not pin a key: it reloads the key set when
  a token names an unknown key.

The end-session endpoint supports RP-initiated logout with `client_id` and one
of the registered post-logout redirect URIs. Without registered post-logout
redirect URIs no redirect back to the application takes place. Token
introspection and userinfo do not evaluate CEA access decisions; they are not a
means to learn whether access is still allowed. The CEA version claims come
only from the ID and access tokens.

## Client types and OIDC configuration

The owner submits the OIDC configuration together with the application; CEA
validates it at submission, resubmission and every update and rejects a
configuration that violates the rules below. Business approval by a platform administrator is manual. After
approval CEA provisions the client; it is usable when the technical activation
is **Active**.

| Item | Value |
| --- | --- |
| Application ID | Chosen at registration: lowercase letters, digits and single hyphens, starting with a letter, not ending with a hyphen, 3 to 40 characters |
| Client ID | `app-<application ID>` |
| Grant types | Authorization code with refresh token only; no implicit, password, client-credentials, device or CIBA grant |
| Offline access | Not available |
| Front-channel logout | Not used |

| Field | Confidential | Public |
| --- | --- | --- |
| Client authentication | Client secret (`client_secret_basic` or `client_secret_post`) | None; PKCE `S256` is enforced |
| Redirect URIs | At least one | At least one |
| Post-logout redirect URIs | Optional | Optional |
| Start URL | Optional | Optional |
| Back-channel logout URL | Required | Not allowed |
| Web origins | Not allowed | Optional |

- **`CEA-CFG-01`** The application should use a confidential client whenever
  it has a backend that can keep a secret; only a confidential client receives
  back-channel logout. A public client accepts the weaker guarantee that access
  ends only when its current access token expires (see
  [guarantees](#guarantees)). The client type cannot change once provisioning
  has started; another client type requires a new application.
- **`CEA-CFG-02`** Redirect URIs, post-logout redirect URIs and the start URL
  must be absolute `https` URLs, or `http://localhost` or `http://127.0.0.1`
  with any port, without fragment and without wildcard. The application must
  send a `redirect_uri` and `post_logout_redirect_uri` exactly as registered.
  Local development URIs may be registered next to production URIs.
- **`CEA-CFG-03`** A confidential client must register a back-channel logout
  URL that uses `https` with a DNS host name, without IP literal, user
  information or fragment, and whose host resolves only to public addresses.
  CEA resolves the host at delivery time, refuses loopback, private,
  link-local, unique-local, multicast and cloud-metadata addresses and follows
  no redirects. A CEA installation running in development mode may
  additionally accept `http://localhost` and `http://127.0.0.1`; the production
  pilot does not, so a locally running application receives no logout
  deliveries from it. A confidential client whose redirect URIs are all
  loopback addresses (`localhost`, `127.0.0.1` or `[::1]`), that is, an
  application that runs only on a developer's machine, may leave the
  back-channel logout URL empty and should do so instead of registering an
  invented URL; CEA requires the URL again as soon as one redirect URI is not
  a loopback address. The obligation applies in full to every application
  reachable outside the developer's machine
  (decision of 2026-12-21 (`docs/specs/public-beta-polish.md#decisions-on-related-tickets-2026-12-21` in the CEA repository)).
- **`CEA-CFG-04`** Web origins (scheme, host and optional port, no path) may be
  registered only for a public client; a confidential client must not register
  any.

### Submission refusals

Besides the configuration rules, CEA refuses a submission for two reasons of
the owner's account (public beta, decided 2026-12-21). They are no obligations
of the application. The management GraphQL API and the owner token API that
the CEA MCP server uses report them alike, as a GraphQL error whose
`extensions` carry `code` and `businessCode`; only the owner can resolve them,
in the CEA management UI:

| `businessCode` | `code` | Meaning | Next step |
| --- | --- | --- | --- |
| `applicationLimitReached` | `CONFLICT` | The account already has the maximum number of applications the CEA installation allows. Archived and rejected applications do not count; platform administrators are exempt. Restoring an archive is refused the same way. | Archive an application that is no longer needed to free a slot, then submit again. |
| `dataProcessingAgreementRequired` | `FORBIDDEN` | The account has not accepted the current version of CEA's data processing agreement (AVV). A new version binds only the next submission; resubmission, configuration updates and archive restoration are not refused. | Accept the agreement on the management UI's submission page (`/applications/new`), which shows it with a link to its text, then submit again. |

## Client secret

A confidential client has no secret after provisioning. The owner generates it
explicitly; the same action rotates it. CEA returns the secret exactly once and
never stores or shows it again.

- **`CEA-SECRET-01`** The client secret must stay in the backend's secret
  storage or environment. It must never reach a browser, a log, a repository or
  an AI assistant's context.
- **`CEA-SECRET-02`** Rotation stops the previous secret immediately. Every
  environment that uses it must receive the new secret; until then its code
  exchanges and refreshes fail. A generation request with an unknown outcome
  may already have rotated the secret.

## Sign-in

- **`CEA-SIGNIN-01`** The application must sign in through the authorization
  endpoint with `response_type=code` and the scope `openid`; other response
  types and grants are refused with `unauthorized_client`. The authorization
  code is valid for 60 seconds and can be exchanged once.
- **`CEA-SIGNIN-02`** A public client must send a PKCE challenge with method
  `S256`; without it CEA answers `invalid_request`. A confidential client
  should use PKCE as well; CEA does not enforce it for confidential clients.
- **`CEA-SIGNIN-03`** The application must generate a fresh `state` and
  `nonce` per sign-in, bind them to the browser that started it, accept each
  authorization response at most once and reject an unknown, reused or expired
  `state` before contacting the token endpoint. The binding must survive the
  delivery of the authorization response, which the browser sends from CEA's
  site to the application's site: with `form_post` it is a cross-site `POST`,
  with which browsers send a cookie only when it is `SameSite=None; Secure`;
  with `query` it is a cross-site top-level `GET`, with which they also send
  `SameSite=Lax` cookies but never `SameSite=Strict` ones. A cookie without
  the `SameSite` attribute counts as `Lax` in Chrome. A sign-in whose binding
  cookie the browser withholds fails this obligation (product owner,
  2026-12-17, #299).

The application receives the authorization response at its redirect URI
either in the query (response mode `query`, the default for
`response_type=code`) or as a form post (`response_mode=form_post`); the
conformance test covers both and runs every check in the mode the
application requests. CEA's identity provider also offers `fragment`
and the JWT-secured response modes (JARM), which the conformance test does not
cover; its test issuer refuses them with `invalid_request`.

A sign-in can stop at a CEA page and never return to the application, for
example when the user leaves the access-denied page open. Pending sign-ins
therefore need an expiry; the reference application uses 10 minutes.

## Access denied

CEA decides on every sign-in, including sign-ins through an existing central
session, whether the user may use the application. The authorization response
carries `error=access_denied` when:

- CEA denies access, or no decision could be obtained;
- the user declines the registration confirmation for the application;
- the user is asked to request access to an invitation-only application, sends
  the request or cancels.

The response carries no reason. After a confirmed registration the response
carries an authorization code.

- **`CEA-DENY-01`** An authorization response with `access_denied` or any other
  error must create no session and grant nothing; an existing local session of
  the browser is not extended by it. The application must not rely on
  `error_description`.
- **`CEA-DENY-02`** A failed code exchange, including `invalid_grant` because
  CEA denied access or the user's CEA versions changed since the browser step,
  must create no session. The application must not retry the same code.

## Tokens and claims

Tokens are JSON Web Tokens signed with `RS256` by the issuer's keys.

| Claim | ID token | Access token | Meaning |
| --- | --- | --- | --- |
| `iss` | yes | yes | The issuer |
| `sub` | yes | yes | Stable subject of the central account at the identity provider |
| `aud` | the client ID | contains the client ID next to other audiences, for example `account` | Audience |
| `azp` | the client ID | the client ID | Authorized party |
| `typ` | `ID` | `Bearer` | Token type |
| `exp`, `iat` | yes | yes | Expiry and issue time, in seconds |
| `sid` | yes | not part of the contract | Central session ID; the same value can return after a new sign-in within the same central session |
| `nonce` | the sign-in's `nonce` | no | Replay protection of the sign-in |
| `email`, `email_verified`, `name`, `preferred_username` | with scopes `email` and `profile` | not part of the contract | Profile of the central account |
| `cea_access_version` | yes | yes | Version of the user's access to this application |
| `cea_availability_version` | yes | yes | Version of the application's availability |
| `cea_account_version` | yes | yes | Version of the user's CEA account |

The three version claims are integers. CEA increases the access version on
registration, block and restore of the user's access, the availability version
on disable and enable of the application, and the account version on
deactivation and activation of the account. A refreshed token keeps the versions of the
token set it replaces; only a new sign-in yields current versions. Refresh
tokens are opaque to the application.

| Lifetime (production pilot) | Value |
| --- | --- |
| Access token | 5 minutes |
| Authorization code | 60 seconds |
| Central session idle / maximum | 30 minutes / 10 hours |
| Refresh-token rotation | Every refresh returns a new refresh token; a used refresh token is rejected |

Lifetimes can differ per CEA installation; the application takes them from
`exp` and `expires_in`, never from constants.

- **`CEA-TOKEN-01`** The application must verify every ID token, access token
  and logout token against the issuer's keys (`CEA-DISC-02`) and must accept
  only the signing algorithm `RS256`; unsigned tokens and other algorithms are
  rejected.
- **`CEA-TOKEN-02`** `iss` must equal the configured issuer.
- **`CEA-TOKEN-03`** An access token's `aud` must contain the client ID and its
  `azp` must equal the client ID; other audiences such as `account`, which
  Keycloak adds, must not cause a rejection. An ID token's `aud` must be the
  client ID.
- **`CEA-TOKEN-04`** Tokens with an `exp` in the past must be rejected. A small
  clock tolerance for clock skew is permitted; its maximum is not fixed in this
  contract version.
- **`CEA-TOKEN-05`** A backend accepting bearer tokens must require `typ`
  `Bearer`, so that an ID token of the same client is not accepted as an access
  token.
- **`CEA-TOKEN-06`** The application must validate the ID token of every token
  response (OpenID Connect Core): signature, issuer, audience, expiry and, at
  sign-in, the `nonce`. After a refresh, `sub` must equal the session's subject.

## Sessions and refresh

- **`CEA-SESSION-01`** The application must not grant access through a local
  session beyond the `exp` of its current access token unless a refresh
  succeeded. Only a successful refresh extends access.
- **`CEA-SESSION-02`** A confidential client must keep with each local session
  the `sub`, the `sid` (when present) and the three `cea_<kind>_version`
  claims of its latest ID token. Back-channel logout selects sessions by them
  (`CEA-LOGOUT-03`, `CEA-LOGOUT-04`).
- **`CEA-REFRESH-01`** Refreshes must be serialized per local session: while a
  refresh is running, other requests of the same session wait for its result
  instead of presenting the same refresh token again. Other sessions remain
  independent.
- **`CEA-REFRESH-02`** After every successful refresh the application must
  replace the stored refresh token with the returned one and never present the
  previous one again.
- **`CEA-REFRESH-03`** When a refresh fails, including `invalid_grant`, a
  transport failure or a lost response, the application must end the local
  session and must not retry with the same refresh token; the user signs in
  again. CEA refuses refresh with `invalid_grant` as soon as it blocks access,
  disables the application or deactivates the account.

## Back-channel logout

Confidential clients receive OpenID Connect Back-Channel Logout 1.0
notifications. Public clients receive none.

A logout token carries `iss`, `aud` (the client ID), `iat`, `exp`, `jti`,
`events` with the member `http://schemas.openid.net/event/backchannel-logout`,
`sub` and, when the ended session had one, `sid`; it never carries `nonce`.
Its JOSE header carries `typ` `logout+jwt` and its payload the claim `typ`
`Logout` (Keycloak 26.8.2).

There are two kinds of logout tokens:

- **Invalidation logout tokens** follow a block of access, a disabled
  application or a deactivated account. Each carries exactly one boundary claim
  `cea_access_version_boundary`, `cea_availability_version_boundary` or
  `cea_account_version_boundary`, a positive integer. CEA records each delivery
  before it ends the provider sessions, so the delivery survives restarts of the
  identity provider and the end of the central session.
- **Regular logout tokens** follow a central logout, for example sign-out at
  the identity provider or a password change or reset that ends sessions. They
  carry no boundary claim.

### Delivery and retry

- CEA sends an HTTP `POST` with the form-encoded parameter `logout_token` to the
  registered back-channel logout URL and waits at most 2 seconds for the answer.
- HTTP `200` or `204` acknowledges the delivery. Any other status, a timeout, a
  redirect or a connection failure counts as failed.
- A failed invalidation logout delivery is retried until it is acknowledged,
  without a limit on the number of attempts; the delay between attempts grows
  up to 5 minutes. Each attempt carries a newly signed token with a new `jti`,
  `iat` and `exp`. A delivery can therefore arrive long after the change that
  caused it, also after access was restored.
- Regular logout tokens are sent once and not retried.

### Obligations

- **`CEA-LOGOUT-01`** A confidential client must accept logout tokens at its
  registered back-channel logout URL: `POST`, form-encoded `logout_token`,
  without cookies or CSRF tokens, answering within 2 seconds.
- **`CEA-LOGOUT-02`** Before changing any session the application must verify
  the logout token's signature (`CEA-TOKEN-01`), `iss`, that `aud` contains the
  client ID, `iat`, `exp`, a non-empty `jti`, the back-channel logout event,
  the presence of `sid` or `sub`, the absence of `nonce`, that the header `typ`,
  when present, is `logout+jwt`, and that every boundary claim is a positive
  integer. The payload claim `typ` `Logout` must not cause a rejection. An invalid token must be answered with
  HTTP `400` and must not change any session.
- **`CEA-LOGOUT-03`** A logout token addresses the local sessions with its
  `sid`; a token without `sid` addresses the local sessions with its `sub`.
  Other sessions must stay untouched.
- **`CEA-LOGOUT-04`** For every boundary claim `cea_<kind>_version_boundary`
  the token carries (`kind` is `access`, `availability` or `account`), the
  application must end only those addressed sessions whose stored
  `cea_<kind>_version` is below the boundary or missing, and keep the others. A
  token without boundary claims ends every addressed session. `sid` alone is
  insufficient, because a session created after access was restored within the
  same central session has the same `sid`.
- **`CEA-LOGOUT-05`** A repeated logout token (same `jti`) must be acknowledged
  without applying its effect again, at least until its `exp`. Retried
  deliveries carry new `jti` values; `CEA-LOGOUT-04` keeps them harmless for
  sessions created after restoration.
- **`CEA-LOGOUT-06`** The application must acknowledge a logout token only
  after it has applied the token's effect. When it cannot apply it, for
  example because the signing keys cannot be loaded, it must answer with a
  status other than `200` or `204`, so that CEA retries invalidation logout
  tokens.
- **`CEA-LOGOUT-07`** A sign-in or refresh that is running when a logout token
  arrives must not create or keep a session that the token addresses under
  `CEA-LOGOUT-03` and `CEA-LOGOUT-04`. The application keeps validated logout
  tokens at least until their `exp` and applies them to sessions that such a
  sign-in or refresh stores afterwards.

## Guarantees

What an integrated application can rely on after CEA blocks access, disables
the application or deactivates an account:

| Effect | Guarantee |
| --- | --- |
| New sign-in, sign-in through an existing central session, code exchange, refresh | Denied as soon as CEA has committed the change |
| Local sessions of confidential clients | Ended when the invalidation logout token is delivered; asynchronous and retried until delivered |
| Access tokens already issued | Remain valid until their expiry, at most 5 minutes on the production pilot |
| Public clients | No back-channel logout; access ends at the latest when the current access token expires, because refresh is denied |

CEA does not promise immediate invalidation of issued access tokens, and no
endpoint provides it. Other users and other applications stay unaffected by a
block or a disabled application.

## Client profiles

| Profile | Applicable obligations |
| --- | --- |
| Confidential | All |
| Public | `CEA-DISC-*`, `CEA-CFG-01`, `CEA-CFG-02`, `CEA-CFG-04`, `CEA-SIGNIN-*`, `CEA-DENY-*`, `CEA-TOKEN-*`, `CEA-SESSION-01`, `CEA-REFRESH-*` |

## Conformance checks

The [conformance test](../packages/conformance/README.md) covers the security
rules of this contract, not only the user stories of its specification
(product owner, 2026-12-17,
specification (`docs/specs/third-party-integration-mcp.md#product-decisions-2026-12-17` in the CEA repository)).
Each check reports one obligation; the back-channel logout checks apply to
confidential clients only.

| Checks | Obligation |
| --- | --- |
| `sign-in` | `CEA-SIGNIN-01`, also when the authorization request lacks the scope `openid`: CEA's Keycloak accepts such a request and issues no ID token, and so does the test issuer, so the check fails it from the request; the checks of the ID token (`nonce-mismatch`, `token-type`, `id-token-*`) then report not applicable as its consequence (product owner, 2026-12-17, #295); for a public client, a sign-in without a PKCE challenge of method `S256` (`CEA-SIGNIN-02`) also fails `sign-in` under `CEA-SIGNIN-01`, because the test issuer refuses such an authorization request as CEA does; the observation names the authorization error and its `error_description` (#314) |
| `cross-site-callback`, `state-missing`, `state-unknown`, `state-reused`, `state-other-browser`, `state-expired`, `nonce-mismatch` | `CEA-SIGNIN-03`; `cross-site-callback` delivers the authorization response under the `SameSite` cookie rules of current browsers and fails, naming the cookie, when the browser withheld the sign-in's binding cookie; the other checks send every cookie, so they still run (product owner, 2026-12-17, #299); `state-other-browser` delivers a valid, unused authorization response in a fresh browser without the cookies of the browser that started the sign-in and fails on a code exchange or access in either browser (#303); `state-expired` needs `signInLifetimeSeconds` (at most 60) in the conformance configuration and is skipped without it |
| `access-denied` | `CEA-DENY-01` |
| `code-exchange-failure` | `CEA-DENY-02` |
| `token-signature`, `token-issuer` | `CEA-TOKEN-01`, `CEA-TOKEN-02` |
| `token-audience`, `token-authorized-party` | `CEA-TOKEN-03` |
| `token-expired` | `CEA-TOKEN-04` |
| `token-unsigned`, `token-hmac-public-key` | `CEA-TOKEN-01`: an access token with `alg` `none`, or signed with HS256 under the issuer's public key as secret, grants nothing |
| `token-type` | `CEA-TOKEN-05`: an ID token of the client in place of the access token grants nothing, neither in a session nor as `Authorization: Bearer` without a session |
| `id-token-signature`, `id-token-issuer`, `id-token-audience`, `id-token-unsigned`, `id-token-hmac-public-key` | `CEA-TOKEN-06`, also for the forged ID tokens (`alg` `none`, HS256 under the issuer's public key) that `CEA-TOKEN-01` rules out as well; the ID token's nonce is checked by `nonce-mismatch` |
| `session-lifetime` | `CEA-SESSION-01`: the test issuer refuses only refreshes after the access token expired, so an application may refresh before the expiry; access after the expiry without a successful refresh fails |
| `refresh-single-flight`, `refresh-rotation`, `refresh-failure` | `CEA-REFRESH-01`, `CEA-REFRESH-02`, `CEA-REFRESH-03`; the checks wait for the `exp` of the access token the test issuer issued last, and refreshing before it is conforming (product owner, 2026-12-18, #312); `refresh-single-flight` fails when a used refresh token is presented again or refreshes of one session overlap, not because sequential refreshes happened; `refresh-failure` fails the first refresh after the expiry |
| `logout-endpoint` | `CEA-LOGOUT-01` |
| `logout-invalid-token` | `CEA-LOGOUT-02`; among other faults it delivers tokens without `iat`, without `exp` and with `iat` in the future, and forged tokens with `alg` `none` or signed with HS256 under the issuer's public key as secret, both with the header `typ` `logout+jwt` (`CEA-TOKEN-01` applies to logout tokens as well) |
| `logout-by-sid`, `logout-by-sub` | `CEA-LOGOUT-03` |
| `logout-boundary-access`, `logout-boundary-availability`, `logout-boundary-account`, `logout-missing-version`, `logout-without-boundaries` | `CEA-LOGOUT-04` |
| `logout-replay` | `CEA-LOGOUT-05`: a repeated token is acknowledged |
| `logout-acknowledgement` | `CEA-LOGOUT-06`: the addressed session has ended when the acknowledgement arrives |
| `logout-during-sign-in`, `logout-during-refresh` | `CEA-LOGOUT-07`; `logout-during-refresh` is skipped when no refresh reaches the test issuer |

The conformance test does not check the other obligations.

## Sources

The statements of this version were verified on 2026-12-16 against the
Keycloak extension and realm in `apps/keycloak`, the OIDC configuration rules in
`packages/domain/src/application/oidc-configuration.ts` and the reference
application in `apps/example`. CEA's side is specified in the Keycloak
specification, sections
3 (`docs/specs/keycloak-identity-provider.md#3-realm-configuration` in the CEA repository),
8 (`docs/specs/keycloak-identity-provider.md#8-oidc-configuration-and-technical-activation` in the CEA repository),
10 (`docs/specs/keycloak-identity-provider.md#10-client-secrets` in the CEA repository) to
14 (`docs/specs/keycloak-identity-provider.md#14-invalidation` in the CEA repository), and in the
outbox delivery specification (`docs/specs/outbox-dead-letters.md` in the CEA repository).
