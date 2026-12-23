# CEA integration

Integrate your application with CEA: local MCP server, conformance test,
TypeScript relying-party library and a reference application. Read-only
release mirror; issues welcome.

CEA signs in the users of integrated applications through its identity
provider (OpenID Connect). This repository holds everything a developer of an
integrated application needs:

| Part | Path | What it is |
| --- | --- | --- |
| [`@initia-group/cea-mcp`](apps/mcp/README.md) | `apps/mcp` | Local MCP server: lets Claude Code or another MCP-capable assistant register your application with CEA, fetch its client secret, guide the implementation and run the conformance test, acting for you as the signed-in application owner |
| [`@initia-group/cea-conformance`](packages/conformance/README.md) | `packages/conformance` | Conformance test: starts your application against a built-in test issuer and checks the obligations of the integration contract; needs no CEA account |
| [`@initia-group/cea-relying-party`](packages/relying-party/README.md) | `packages/relying-party` | TypeScript relying-party library for backends: token validation, sign-in, sessions, single-flight refresh and back-channel logout as the contract requires |
| [Express starter](apps/starter/README.md) | `apps/starter` | A minimal Express application on the relying-party library to copy as the start of your own; set issuer, client ID and secret and run `npm start` |
| [Reference application](apps/example/README.md) | `apps/example` | A complete Express and React application built on the relying-party library; not published to npm |
| [Integration contract](docs/integration-contract.md) | `docs/integration-contract.md` | What an integrated application relies on and must do; the conformance checks name its obligations |

The packages need Node.js 22.12 or later on macOS or Linux; Windows is not
supported yet. They are MIT-licensed ([LICENSE](LICENSE)).

## Getting started

The quickstart at <https://cea.initia.group/quickstart> walks through every
step from a new account to the first sign-in of an end user, in English and
German.

### Get a CEA account

CEA is a free public beta at `https://cea.initia.group`, without guaranteed
availability.

1. Open `https://cea.initia.group/sign-in`, choose **Register** and confirm
   your e-mail address. The account signs you in to the management UI and to
   the MCP server.
2. Register your application in the management UI (**Register
   application**) or through the MCP server below. A CEA administrator
   approves every application; you receive an e-mail with the result.
3. After the approval, the application's page shows the issuer and the client
   ID; generate the client secret there, or let the MCP server fetch it.

### The Express starter

The [Express starter](apps/starter/README.md) is the shortest way to a
working sign-in in Node.js: copy `apps/starter`, put the issuer, client ID and
secret into its `.env` and run `npm install` and `npm start`. Its README lists
the values to register. From a clone of this repository, run `npm ci` and
`npm run build` first, then `npm start` in `apps/starter`.

### With an assistant: the MCP server

Add the MCP server to Claude Code in the project you want to integrate:

```sh
claude mcp add cea -- npx -y @initia-group/cea-mcp
```

Then ask the assistant to integrate the project with CEA. It signs you in,
registers and submits the application, and once a CEA administrator approved
it, fetches the client secret, implements the integration and runs the
conformance test. Other MCP clients and the settings are described in the
[MCP server's README](apps/mcp/README.md).

### Without an assistant: the library and the conformance test

1. Read the [integration contract](docs/integration-contract.md) and register
   your application with CEA.
2. In a TypeScript backend, install the relying-party library and follow its
   [README](packages/relying-party/README.md):

   ```sh
   npm install @initia-group/cea-relying-party
   ```

3. Describe how to start your application in a `cea-conformance.json` and run
   the conformance test, also in your CI
   ([configuration](packages/conformance/README.md#configuration)):

   ```sh
   npx @initia-group/cea-conformance
   ```

### The reference application

The [reference application](apps/example/README.md) shows a complete
integration of a confidential client on the library's PostgreSQL storage,
with its own PostgreSQL database in Docker. From a clone of this repository,
with Docker running:

```sh
npm ci
npm run build
cd apps/example
node ../../packages/conformance/dist/cli.js
```

runs the conformance test against it with the test issuer, without a CEA
account. To run it against CEA, register an application through CEA with the
redirect URI `http://localhost:4100/auth/callback` and the post-logout
redirect URI `http://localhost:4100/`, then start it from `apps/example`:

```sh
CEA_EXAMPLE_ISSUER=<issuer shown by CEA> \
CEA_EXAMPLE_CLIENT_ID=app-<application ID> \
CEA_EXAMPLE_CLIENT_SECRET=<client secret> \
npm run dev
```

and open `http://localhost:4100`. `npm run dev` starts and migrates its
database (`127.0.0.1:54331`) and, on the first start, writes a generated
encryption key and cookie-signing secret into the untracked `.env` at the root
of this repository. The variables are listed under
[Configuration](apps/example/README.md#configuration) in its README. That
README also describes CEA's internal development environment (`npm run dev`,
`npm run dev:example`, Mailpit and the acceptance tests); those commands and
the documents it names "in the CEA repository" are not part of this mirror.

## Working in this repository

```sh
npm ci
npm run build
npm run typecheck
npm test
npm run test:postgres   # the reference application's conformance test; needs Docker
```

The tests that need CEA's own identity provider or API run in CEA's private
repository and are not part of this mirror.

## About this repository

This is a read-only **release mirror**. CEA develops the packages, the
reference application and the integration contract in a private repository.
Each release replaces the content of this repository with one snapshot commit
and a tag `v<version>`; each tag matches the npm version of all three packages,
which are published from this repository by
[`.github/workflows/npm-publish.yml`](.github/workflows/npm-publish.yml) with
npm provenance. The default branch always holds the latest release.

- **Issues are welcome.** Report bugs and ask questions with the issue form
  under **Issues → New issue** (see [CONTRIBUTING.md](CONTRIBUTING.md)).
- **Pull requests are not accepted.** A commit here would be overwritten by
  the next release; describe the change you need in an issue instead.
- **Security vulnerabilities** are reported privately, never in an issue
  (see [SECURITY.md](SECURITY.md)).
