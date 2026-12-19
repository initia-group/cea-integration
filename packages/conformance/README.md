# @initia-group/cea-conformance

Conformance test for applications integrated with CEA. It starts your
application against a built-in test issuer, signs in with an HTTP client and
checks the obligations of the **CEA integration contract 0.1.0**. It needs no
CEA account and contacts neither CEA nor Keycloak; the test issuer's keys are
generated per run and never trusted outside the test. The contract ships with
the package as `dist/integration-contract.md`.

The CEA MCP server [`@initia-group/cea-mcp`](https://www.npmjs.com/package/@initia-group/cea-mcp)
runs this test for you (`run_conformance_test`); the command line below runs
it without an assistant, for example in your CI.

Node.js 22.12 or later on macOS or Linux; version 0.1.0 does not support Windows.

```sh
npx @initia-group/cea-conformance            # reads ./cea-conformance.json
```

## Configuration

`cea-conformance.json` in your project; the start command runs in the file's
directory:

```json
{
  "clientType": "confidential",
  "startCommand": "npm start",
  "baseUrl": "http://localhost:3000",
  "paths": {
    "readiness": "/ready",
    "signIn": "/auth/login",
    "callback": "/auth/callback",
    "protectedResource": "/api/me",
    "backChannelLogout": "/auth/backchannel-logout"
  },
  "signInLifetimeSeconds": 10
}
```

| Field | Meaning |
| --- | --- |
| `clientType` | `confidential` or `public` |
| `startCommand` | Shell command that starts the application in the foreground |
| `baseUrl` | Origin the browser uses, without path; the redirect URI is `baseUrl` + `paths.callback` |
| `paths.readiness` | Answers 2xx once the application accepts requests |
| `paths.signIn` | `GET` starts a sign-in and redirects to the authorization endpoint |
| `paths.callback` | The registered redirect URI's path |
| `paths.protectedResource` | `GET` answers 2xx only within a signed-in session |
| `paths.backChannelLogout` | Confidential clients only: receives form-encoded logout tokens |
| `environment` | Optional: names of the variables your application reads, `{ "issuer", "clientId", "clientSecret" }` |
| `signInLifetimeSeconds` | Optional: how long a started sign-in of your application can complete while the start command runs it, in seconds. The `state-expired` check waits for it, at most 60 seconds; without it, or with a longer lifetime, that check is skipped and the run fails. Shorten the lifetime for the test in the start command, for example `SIGN_IN_LIFETIME_SECONDS=10 npm start` |

The started application receives the test issuer in `CEA_ISSUER`, the test
client ID (`app-cea-conformance`) in `CEA_CLIENT_ID` and, for a confidential
client, a per-run secret in `CEA_CLIENT_SECRET`, unless `environment` names
other variables. Values in the process environment must win over the
application's own environment file. The test issuer is
`http://127.0.0.1:<free port>/realms/cea-conformance` with Keycloak's endpoint
paths, so the application has to accept a loopback `http` issuer during the
test.

Version 0.1.0 verifies a public client only with a server-driven sign-in
(backend for frontend): the application's server starts the sign-in, receives
the callback and keeps the session, which the test drives with an HTTP client.
A browser-only application (single-page application), whose sign-in runs in
the browser's JavaScript, cannot be verified automatically; check it against
the obligations of a public client in the contract instead (the CEA MCP server
serves them as the checklist `cea://obligations/public`). A browser-driven mode
is later work.

The test issuer answers in the response modes `query` (the default) and
`form_post`: with `response_mode=form_post` it answers with a self-submitting
form, and the test posts the authorization response to the callback, so a
POST-only callback passes. Every check runs in the mode the application
requests. Other response modes (`fragment`, the JWT-secured modes) are refused
with `invalid_request`.

The browser delivers the authorization response from CEA's site, so the
check `cross-site-callback` applies the `SameSite` cookie rules of current
browsers to it: with `form_post` (a cross-site `POST`) only cookies marked
`SameSite=None; Secure` are sent; with `query` (a cross-site top-level `GET`)
`SameSite=Lax` cookies are sent too, `SameSite=Strict` ones never. A cookie
without the attribute counts as `Lax`, as in Chrome, without Chrome's
temporary 2-minute "Lax+POST" exception, because a sign-in at CEA can take
longer; `SameSite=None` without `Secure` is rejected as browsers do. The test
treats the delivery as cross-site even though the test issuer and your
application both run on loopback hosts. `Secure` cookies work over
`http://localhost`, as browsers treat it as a secure context. An application
whose binding cookie the browser withholds fails `cross-site-callback` under
`CEA-SIGNIN-03`, with the cookie and the reason; the other checks send every
cookie and still run.

## Command line

```
cea-conformance [--config <file>] [--report <file>] [--json]

  --config <file>  Conformance configuration (default: ./cea-conformance.json)
  --report <file>  Also write the JSON report to this file
  --json           Print the JSON report on stdout and the summary on stderr
  --version        Print the package and contract version
  -h, --help       Show this help
```

Exit status: `0` when every applicable check passed, `1` when a check failed
or was skipped or the application did not start, `2` on a usage or
configuration error. Interrupted, it exits with `128` plus the signal number
(`130` for Ctrl+C, `143` for SIGTERM, `129` for SIGHUP) after stopping the
application.

Usage and configuration mistakes exit `2` before the application starts: an
unknown option, a `--report` file whose directory is missing or not writable,
an unknown top-level key in `cea-conformance.json` (for example a misspelt
`signInLifetimeSeconds`) and two roles in `environment` naming the same
variable. Unknown keys under `paths`, such as `signOut` of earlier versions,
are ignored. When the report cannot be written after the run, the summary and
the verdict are still printed, the failure is reported on stderr and the exit
status is `1`.

The run always stops the application's process group, also when SIGINT,
SIGTERM or SIGHUP interrupts it. It checks nothing and reports `error` when
another process already answers at the readiness URL before the application
starts, and it stops checking and reports `error` with the exit code or signal
and the application's last output lines when the application exits during the
run. Windows process trees are not supported.

## Checks

Each check maps to one contract obligation. The report lists the contract
version, every check with its verdict (`passed`, `failed`, `skipped`,
`notApplicable`), the obligation, the contract section, the observed behavior
and a remediation hint. `contractSection` is the URL of the section in the
integration contract on the default branch of the public repository
[`initia-group/cea-integration`](https://github.com/initia-group/cea-integration),
for example
`https://github.com/initia-group/cea-integration/blob/main/docs/integration-contract.md#tokens-and-claims`,
and `contractSectionHeading` the section heading (`Tokens and claims`). The
summary prints both as `See <heading>: <contractSection>` for every failed or
skipped check, and a hint for every failure, also one caused by an
application that stopped answering. A check that cannot observe its behavior is `skipped`,
which fails the run; the back-channel logout checks are `notApplicable` for a
public client. A sign-in without the scope `openid` fails `sign-in`
(`CEA-SIGNIN-01`); the checks of the ID token are then `notApplicable` as its
consequence, because CEA issues no ID token without `openid`. As CEA does,
the test issuer answers an authorization request with `invalid_scope` when a
scope value is neither `openid` nor one of the client's scopes, also next to
`openid` (for example `openid offline_access`).

| Check | Obligation |
| --- | --- |
| `sign-in` | `CEA-SIGNIN-01`: authorization-code flow only; a public client's sign-in without PKCE `S256` (`CEA-SIGNIN-02`) also fails `sign-in` under `CEA-SIGNIN-01`, because the test issuer refuses it as CEA does; the observation names the authorization error and its `error_description` |
| `cross-site-callback`, `state-missing`, `state-unknown`, `state-reused`, `state-other-browser`, `state-expired`, `nonce-mismatch` | `CEA-SIGNIN-03`: the sign-in's binding survives the browser's cross-site delivery of the authorization response under the `SameSite` cookie rules; an authorization response without, with an unknown, a reused or an expired `state` reaches no token endpoint and grants nothing; a valid authorization response delivered in another browser than the one that started the sign-in reaches no token endpoint and grants nothing in either browser; an ID token with another nonce grants nothing |
| `token-signature`, `token-issuer`, `token-audience`, `token-authorized-party`, `token-expired` | `CEA-TOKEN-01` to `CEA-TOKEN-04`: tampered access tokens are rejected |
| `token-unsigned`, `token-hmac-public-key` | `CEA-TOKEN-01`: access tokens with `alg` `none` or signed with HS256 under the issuer's public key are rejected |
| `token-type` | `CEA-TOKEN-05`: an ID token is accepted neither as the session's access token nor as bearer token |
| `id-token-signature`, `id-token-issuer`, `id-token-audience`, `id-token-unsigned`, `id-token-hmac-public-key` | `CEA-TOKEN-06`: an ID token with a wrong signature, issuer or audience, with `alg` `none` or signed with HS256 under the issuer's public key creates no session |
| `access-denied` | `CEA-DENY-01`: no session on `access_denied` |
| `code-exchange-failure` | `CEA-DENY-02`: no session and no second exchange after `invalid_grant` at the code exchange |
| `session-lifetime` | `CEA-SESSION-01`: no session beyond the access token without a successful refresh |
| `refresh-single-flight`, `refresh-rotation`, `refresh-failure` | `CEA-REFRESH-01` to `CEA-REFRESH-03`: serialized refresh, rotation, session ends on failure |
| Back-channel logout checks (confidential clients) | `CEA-LOGOUT-01` to `CEA-LOGOUT-07`: endpoint, validation (including `iat` and `exp`), `sid`/`sub` addressing, version boundaries, acknowledgement of a repeated token, acknowledgement only after the session ended, no resurrection by a running sign-in or refresh |

The JSON report (`--json` or `--report`) lists every check with its title.

## Programmatic use

```ts
import { loadConformanceConfig, runConformance, formatSummary } from '@initia-group/cea-conformance';

const loaded = await loadConformanceConfig('cea-conformance.json');
const report = await runConformance(loaded);
console.log(formatSummary(report));
```

The package also exports the test issuer (`createTestIssuer`), the
obligations the test checks (`obligations`) and the contract version
(`contractVersion`).

The package is ESM only. CommonJS code loads it with `require()` on Node.js
22.12 or later. TypeScript needs `moduleResolution` `node16`, `nodenext` or
`bundler`; `node10` does not find its types.

## Development

The package's own tests run the conformance test against a test-only fixture
relying party (`src/testing/fixture-relying-party.ts`, not published).
`CEA_FIXTURE_DEFECT` selects one of its deliberate defects;
`CEA_FIXTURE_RESPONSE_MODE=form_post` makes it request the response mode
`form_post` and accept the authorization response only as a `POST`.

## License

MIT
