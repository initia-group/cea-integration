# CEA MCP server (`@initia-group/cea-mcp`)

A local [Model Context Protocol](https://modelcontextprotocol.io) server that
lets Claude Code or another MCP-capable assistant register an application with
CEA and integrate it, acting for the signed-in application owner. It runs on
the developer's machine over stdio and uses only CEA's public HTTP and OIDC
contracts.

Version 0.1.0 implements both steps of the integration (step 1: sign in,
register and submit, status; step 2: client secret, implementation guidance and
conformance test) and **integration contract 0.1.0**. The contract ships with
the package (`dist/integration-contract.md`) and is offered to the assistant as
the resource `cea://integration-contract`. The server runs the conformance test
of [`@initia-group/cea-conformance`](https://www.npmjs.com/package/@initia-group/cea-conformance),
a dependency of the package, and recommends the TypeScript library
[`@initia-group/cea-relying-party`](https://www.npmjs.com/package/@initia-group/cea-relying-party).

## Setup

Node.js 22.12 or later is required, on macOS or Linux; this version does
not support Windows. Claude Code, from the project that integrates CEA:

```sh
claude mcp add cea -- npx -y @initia-group/cea-mcp
```

Other MCP clients start the command `npx -y @initia-group/cea-mcp` over stdio
with the project directory as working directory, for example in an
`mcpServers` configuration file:

```json
{
  "mcpServers": {
    "cea": {
      "command": "npx",
      "args": ["-y", "@initia-group/cea-mcp"]
    }
  }
}
```

The server uses the production pilot `https://cea.initia.group` unless a base
URL is given. Another CEA installation, for example a local one:

```sh
claude mcp add cea -- npx -y @initia-group/cea-mcp --base-url http://localhost:5173
```

or `"args": ["-y", "@initia-group/cea-mcp", "--base-url", "http://localhost:5173"]`,
or the variable `CEA_BASE_URL` in the client's `env` settings.

| Setting | Default | Purpose |
| --- | --- | --- |
| `--base-url <url>` or `CEA_BASE_URL` | `https://cea.initia.group` (production pilot) | CEA installation; `http://localhost:5173` for a local CEA. The argument wins over the variable; `--base-url` without a value stops the server with an error. |
| `CEA_MCP_CONFIG_DIR` | `$XDG_CONFIG_HOME/cea-mcp`, else `~/.config/cea-mcp` (Windows, which 0.1.0 does not support, would use `%APPDATA%\cea-mcp`) | Directory of the credential file. It must be an absolute path; a relative value stops the server at startup with a message naming the variable. A relative `XDG_CONFIG_HOME` (or, on Windows, `APPDATA`) is ignored in favour of the default location, as the XDG Base Directory specification requires, so the credentials never land in the project the server runs in. |
| `CEA_MCP_BROWSER` | System browser | Executable that receives the sign-in URL as its only argument, for automated runs |

The issuer, the API URL and the OIDC client ID (`cea-mcp`) come from the
installation's metadata at `<base URL>/public-api/integration`.

### Long-running tools and client timeouts

`sign_in` waits up to 5 minutes until the sign-in in the browser is completed,
and `run_conformance_test` usually takes a few minutes. While either runs, the
server sends an MCP progress notification every 15 seconds to a client that
passes a progress token. A client that resets its request timeout on progress
(in the MCP SDKs: a progress callback and `resetTimeoutOnProgress: true`) needs
no further setting. A client that does not reset on progress fails these calls
after its request timeout (60 seconds by default in the MCP SDKs) while the
flow keeps running: set its tool-call timeout to at least 6 minutes, in Claude
Code for example with the environment variable `MCP_TOOL_TIMEOUT=360000`.

## Use

In Claude Code the prompts appear as `/mcp__cea__register`,
`/mcp__cea__status`, `/mcp__cea__integrate` and `/mcp__cea__verify`.

| Prompt | Purpose |
| --- | --- |
| `register` | Step 1: sign in if needed, choose application ID, name, OIDC configuration and registration policy with CEA's recommendations (always asks for the policy, explains Open and Invitation only and recommends Invitation only for internal tools), validate, submit; ends with the application In Review |
| `status` | Review status, review reason, availability and technical activation; edit and resubmit on Changes Required; explains that rejection is final |
| `integrate` | Step 2, started by the developer after approval: checks the preconditions, places the client secret, guides the implementation (TypeScript: the relying-party library `@initia-group/cea-relying-party`, with the reference application as example; other languages: the language-neutral obligations), runs the conformance test until it passes and explains how to try a real sign-in; once the application is Active and Invitation only, offers to invite people and points out that the owner already has access without an invitation |
| `verify` | Reruns only the conformance test and fixes its findings |

| Tool | Result (`structuredContent`) |
| --- | --- |
| `sign_in` | Opens the browser and waits up to 5 minutes, with progress notifications. `{ status: "signedIn", ceaBaseUrl, account: { accountId, email } }` |
| `sign_out` | Deletes the credential and ends the CEA sign-in session. `{ status: "signedOut", ceaBaseUrl, wasSignedIn, identityProviderSessionEnded }` |
| `get_account` | `{ status: "signedIn" \| "signedOut", ceaBaseUrl, account? }` |
| `validate_oidc_configuration` | Local check of `applicationId?`, `name?`, `oidcConfiguration` and `registrationPolicy?`. `{ valid, problems: [{ field, code, message, obligation? }], recommendations: [string], registrationPolicy }` |
| `submit_application` | Submits with `registrationPolicy` (`open` when omitted). `{ application, nextSteps, projectLink: { path, ceaBaseUrl, applicationId, replacedApplicationId? } }` |
| `get_application_status` | `{ application, nextSteps }` |
| `resubmit_application` | Edit and resubmit on Changes Required. `{ application, nextSteps }` |
| `update_oidc_configuration` | `{ application, nextSteps }` |
| `change_registration_policy` | Sets `registrationPolicy` (`open` or `invitationOnly`, required) without a review; refused while the application is archived (`ceaRejected` with `businessCode: "applicationArchived"`) or rejected (`applicationRejected`). Requesting the current policy changes nothing. `{ application, nextSteps }` |
| `invite_to_application` | Invites a person by `email` (required) to an invitation-only application that is approved and enabled; at most 50 invitations per application and day. The answer is the same whether or not the address has a CEA account, already has access, is already invited or belongs to the owner. `{ status: "invitationSent", applicationId, email, nextSteps }` (`email` normalized by CEA) |
| `list_application_access` | The access list of an invitation-only application: e-mail address and status of every person, the owner first, then accesses, then invitations not yet resolved to an account. `{ applicationId, people: [{ email, status }], nextSteps }` with `status` `owner`, `invited`, `invitationUndeliverable`, `active` or `blocked`; never a block reason, account ID or access history |
| `withdraw_invitation` | Withdraws the invitation of `email` (required) while the person is invited and removes the access; the address can be invited again. Same answer whether or not the invitation created the account. `{ status: "invitationWithdrawn", applicationId, email }` (`email` normalized by CEA) |
| `prepare_integration` | Step 2. Requires Approved, Enabled and technical activation Active, otherwise `preconditionsNotMet` with `missing` (`approved`, `enabled`, `active`, `notArchived`), the statuses and the review reason. Ensures Git ignores the environment file, generates the client secret and writes issuer, client ID and secret into the file. For a confidential client every generation needs `confirmRotation: true` (see Environment file below); without it the tool answers `rotationConfirmationRequired` and generates nothing. `{ application: { id, clientId, clientType, issuer }, environmentFile: { path, variables, secret: "generated" \| "rotated" \| "notApplicable" }, gitignore: { path, added }, nextSteps }` |
| `run_conformance_test` | Runs the conformance test against the project's application; takes a few minutes, with progress notifications. `{ configurationFile: { path, status: "created" \| "updated" \| "existing" }, verdict, summary, report, nextSteps }`; `report` is the conformance test's JSON report |

`application` holds `id`, `name`, `clientId`, `issuer`, `registrationPolicy`
(`open` or `invitationOnly`), `reviewStatus`
(`IN_REVIEW`, `APPROVED`, `CHANGES_REQUIRED`, `REJECTED`), `reviewReason`,
`availability` (`ENABLED`, `DISABLED`), `availabilityReason`,
`technicalActivation` (`NOT_PROVISIONED`, `PROVISIONING`, `ACTIVE`,
`PROVISIONING_FAILED`), `provisioningErrorCode`, `isArchived` and
`oidcConfiguration`. `oidcConfiguration` has `clientType` (`confidential` or
`public`), `redirectUris`, `postLogoutRedirectUris`, `backChannelLogoutUrl`,
`webOrigins` and `startUrl`. Absent values are omitted. The application-related
tools accept `projectDirectory` (absolute path; default: the server's working
directory) and, except `submit_application`, `applicationId` (default: the
project link). `prepare_integration` also accepts `environmentFile` (relative to
the project root, default `.env`), `environment` (variable names) and
`confirmRotation`; `run_conformance_test` accepts `configuration` (the content
of `cea-conformance.json`, which it creates or replaces) and `environmentFile`
(an environment file whose secret the report must not show, besides the one
recorded in the project link and `.env`). The report never shows the secret of
any of these files under the variable recorded in the project link, the one of
`cea-conformance.json` or `CEA_CLIENT_SECRET` (any non-empty assignment), nor
its URL-encoded forms or the base64 of `<client ID>:<secret>` of a Basic
authorization header; only string values of the result are changed.

Failures return `isError: true` with `{ error: { code, message, ... } }`.
Codes: `signInRequired`, `signInDenied`, `signInFailed`, `signInTimedOut`,
`inactiveAccount` (a platform administrator deactivated the account; the
sign-in is kept for a reactivation), `accountNotUsable` (e-mail address not verified),
`ceaUnavailable`, `validationFailed` (with `problems`, each with `field`,
`code` and `message`; arguments that do not match a tool's input schema are
reported with `argumentMissing` or `argumentInvalid` and the path of the
argument, for example `configuration.signInLifetimeSeconds`), `ceaRejected` (with
CEA's `businessCode` and `graphqlCode`; see below), `applicationNotFound`,
`projectNotLinked`, `projectLinkedElsewhere`, `preconditionsNotMet`,
`rotationConfirmationRequired`, `secretOutcomeUnknown` (the answer to the
secret request was lost; not retried), `secretNotSaved`,
`environmentFileTracked` (Git tracks the environment file),
`environmentFileUnsafe` (the environment file or a directory on its path is a
symbolic link, or Git still does not ignore the file after the ignore rule was
added; no secret is generated and the file is not written),
`conformanceConfigurationMissing`, `internalError`.

Two refusals of `submit_application` need the owner in the CEA management UI,
because the MCP server can neither archive applications nor accept the data
processing agreement. Their `ceaRejected` error adds `managementUrl` and
`nextSteps`:

| `businessCode` | Meaning | `managementUrl` and next steps |
| --- | --- | --- |
| `applicationLimitReached` | The account already has the maximum number of applications; archived and rejected applications do not count | `<base URL>/applications`: archive an application that is no longer needed to free a slot, then call `submit_application` again |
| `dataProcessingAgreementRequired` | The account has not accepted the current version of CEA's data processing agreement (AVV) | `<base URL>/applications/new`: the owner accepts the agreement there (with a link to its text), then call `submit_application` again |

| Resource | Content |
| --- | --- |
| `cea://integration-contract` | The integration contract the server implements |
| `cea://obligations/confidential` | Checklist of every obligation |
| `cea://obligations/public` | Checklist of the obligations of the public-client profile |

The invitation tools work only on the owner's own invitation-only
applications. On an Open application they answer `ceaRejected` with
`businessCode: "applicationNotInvitationOnly"` and a next step to
`change_registration_policy`; another account's application answers
`applicationNotFound`. Further `ceaRejected` business codes:

| `businessCode` | Tool | Meaning |
| --- | --- | --- |
| `applicationNotApproved` | `invite_to_application` | The application is not approved yet |
| `applicationDisabled` | `invite_to_application` | The application is disabled |
| `applicationArchived` | `invite_to_application` | The application is archived |
| `invitationLimitReached` | `invite_to_application` | 50 invitations to the application today; try again tomorrow |
| `invitationEmailInvalid` | `invite_to_application`, `withdraw_invitation` | The e-mail address is not valid |
| `invitationNotFound` | `withdraw_invitation` | No invitation exists for the address |
| `invitationNotPending` | `withdraw_invitation` | The person has already signed in; only blocking applies, in the management UI |

The server offers no archive, restore or administrator operation; business
approval stays manual in the CEA management UI. Resending invitations,
accepting or declining access requests, blocking and restoring access and the
block reasons and access history stay in the management UI as well (decided
2026-12-22).

The registration policy decides who may sign in to the application (decided
2026-12-22): with `open`, every person with a CEA account registers by
confirming it; with `invitationOnly`, only people the owner invites get
access, and others can request access, which the owner decides in the CEA
management UI.

## Files

- **Credential file** `credentials.json` in the configuration directory, outside
  every project, mode `0600` in a `0700` directory, one entry per CEA base URL.
  It holds the refresh and access tokens of the owner's sign-in; tool results
  never contain them. `sign_out` deletes the entry and ends the Keycloak
  session.
- **Project link** `cea-integration.json` in the project root, written by
  `submit_application`: `{ "ceaBaseUrl", "applicationId" }`;
  `prepare_integration` adds the project-relative `"environmentFile"` it
  wrote and the `"secretVariable"` holding the client secret. It contains no secret and may be committed.
- **Environment file** `.env` in the project root (decided 2026-12-16), or the
  project's own file passed as `environmentFile`, written by
  `prepare_integration` with mode `0600`: `CEA_ISSUER`, `CEA_CLIENT_ID` and,
  for a confidential client, `CEA_CLIENT_SECRET`, the default variable names of
  the conformance test. Other names come from the `environment` argument or the
  `environment` of `cea-conformance.json`. Other lines of the file stay. The
  secret travels only from CEA's answer into this file; tool results, log
  lines and errors never contain it, and the result of `run_conformance_test`,
  including the application output, is scrubbed of it. Before the secret is generated, the file must be ignored by Git: an
  existing rule of a `.gitignore` file is kept (`.git/info/exclude` and the
  global excludes file do not count, as they do not travel with the
  repository), otherwise `/.env` (the project-relative path, with the gitignore
  glob characters `*`, `?`, `[`, `]` and `\` escaped) is appended to
  `.gitignore`. Afterwards Git is asked again; if a shared rule still does not
  ignore the file, for example because a deeper `.gitignore` negates it with
  `!.env`, the tool answers `environmentFileUnsafe` naming the path and
  generates no secret. A file Git already tracks is refused. An environment file that is a symbolic link, or
  whose path leads through a symbolically linked directory (even one inside
  the project), is refused with `environmentFileUnsafe` naming the path; a
  path outside the project is refused with `validationFailed`. Nothing is
  written in either case. For a confidential client every secret generation
  needs `confirmRotation: true`, also the first one and also when the
  environment file holds no secret (product decision of 2026-12-18): CEA keeps
  no secrets and cannot tell whether one is already in use elsewhere, and a
  generated secret replaces it, so a secret in use elsewhere stops working at
  once and must be replaced in every environment that uses it. Without the
  confirmation the tool answers `rotationConfirmationRequired` and generates
  nothing. Any non-empty assignment of the secret variable anywhere in the file
  counts as an existing secret (`secret: "rotated"`); the generated secret
  replaces the assignments of the variable and every other line stays. Public
  clients need no confirmation. A lost answer to the secret request is reported as
  `secretOutcomeUnknown` and never retried.
- **Conformance configuration** `cea-conformance.json` in the project root
  (format: README of `@initia-group/cea-conformance`), created by
  `run_conformance_test` from its `configuration` argument.

## Development

The package is developed in the CEA repository (`apps/mcp`):

```sh
npm run build --workspace=@initia-group/cea-mcp   # dist/ plus the shipped contract
npx vitest run --project=@initia-group/cea-mcp      # builds, then tests over stdio
```

The tests start the built server through an MCP client over stdio, the CEA
API in test mode as a separate process (in-memory data) and an in-process test
issuer in place of Keycloak; a test browser (`CEA_MCP_BROWSER`) completes the
sign-in. To prove within seconds that long-running tools outlive the client
timeout, the tests lower the progress interval with
`CEA_MCP_PROGRESS_INTERVAL_MS` (only values below the 15-second default take
effect). The API's simulated identity provider (test mode) provisions the
OIDC clients and rotates client secrets. They assert on tool results, the
server log and files only. The build compiles the conformance package first;
the built server loads its `dist/`, as the published packages do. The package
imports no CEA workspace except the conformance test's public exports, also
not in tests.

`npm run test:dev:mcp` (from the repository root) is the end-to-end
acceptance against a complete local CEA on an isolated Compose project: real
Keycloak sign-in, step 1, administrator approval, provisioning by the real
worker, step 2 and a passing conformance run of the reference application.
Releases: `docs/releasing-npm-packages.md` in the repository.

## License

MIT
