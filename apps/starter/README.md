# CEA Express starter

A minimal Express application whose users sign in through CEA. It uses only
the relying-party library
[`@initia-group/cea-relying-party`](https://github.com/initia-group/cea-integration/blob/main/packages/relying-party/README.md)
and three environment variables: issuer, client ID and client secret. Copy
this directory as the start of your own application, or read
[`src/server.ts`](src/server.ts) (about 200 lines) to see what an integration
needs.

It needs Node.js 22.12 or later on macOS or Linux.

## 1. Create a CEA account

1. Open `https://cea.initia.group/sign-in` and choose **Register** on the
   sign-in page.
2. Enter your name, e-mail address and a password, accept the terms of use
   and confirm your e-mail address with the link CEA sends you.

The account is free during the public beta. The same account signs you in to
the management UI at `https://cea.initia.group` and to the MCP server
[`@initia-group/cea-mcp`](https://github.com/initia-group/cea-integration/blob/main/apps/mcp/README.md).

## 2. Register your application

In the management UI, choose **Register application** and enter:

| Field | Value |
| --- | --- |
| Application ID | Your choice, for example `my-app`; the client ID becomes `app-my-app` |
| Client type | Confidential |
| Redirect URIs | `http://localhost:3000/auth/callback` (add your production URI, for example `https://app.example.com/auth/callback`) |
| Post-logout redirect URIs | `http://localhost:3000/` |
| Back-channel logout URL | The public `https` URL of your deployed application, for example `https://app.example.com/auth/backchannel-logout` |

A CEA administrator reviews every application by hand, usually within about
30 minutes and at most one day; you receive an e-mail once it is approved. CEA accepts only a public `https` back-channel logout URL, so the
starter running on `localhost` receives no logout deliveries; sign-in and
sign-out work locally all the same. The rules for these values are in the
[integration contract](https://github.com/initia-group/cea-integration/blob/main/docs/integration-contract.md#client-types-and-oidc-configuration).

With an AI coding assistant, the MCP server registers and submits the
application for you: see the [MCP server's README](https://github.com/initia-group/cea-integration/blob/main/apps/mcp/README.md).

## 3. Configure and start

Once the application is approved and its technical activation is **Active**,
open its page in the management UI: it shows the issuer and the client ID.
Choose **Generate client secret** and copy the secret; CEA shows it only once.

```sh
cp .env.example .env    # then fill in CEA_ISSUER, CEA_CLIENT_ID and CEA_CLIENT_SECRET
npm install
npm start
```

Open `http://localhost:3000` and choose **Sign in**. After signing in at CEA
and confirming the registration for your application, the page shows your
name; `http://localhost:3000/api/me` returns your identity as JSON.

## Configuration

| Variable | Meaning |
| --- | --- |
| `CEA_ISSUER` | The exact issuer CEA shows, `https://login.initia.group/realms/cea` for `cea.initia.group` |
| `CEA_CLIENT_ID` | `app-<application ID>` |
| `CEA_CLIENT_SECRET` | The generated client secret; keep it out of version control (`.env` is ignored by `.gitignore`) |
| `PORT` | Optional; default `3000` |
| `PUBLIC_ORIGIN` | Optional; the origin the browser uses, default `http://localhost:<PORT>`. Behind a proxy, for example `https://app.example.com` |
| `SIGN_IN_LIFETIME_SECONDS` | Optional; how long a started sign-in can complete, default 600 |

Variables set in the shell win over `.env`.

## Routes

| Route | What it does |
| --- | --- |
| `GET /` | Page with **Sign in**, or the signed-in name and **Sign out** |
| `GET /auth/login` | Starts the sign-in at CEA |
| `GET /auth/callback` | The redirect URI: completes the sign-in and sets the session cookie |
| `POST /auth/logout` | Ends the session here and at CEA |
| `POST /auth/backchannel-logout` | Receives CEA's logout tokens |
| `GET /api/me` | Protected: the signed-in identity, otherwise `401` |
| `GET /ready` | Readiness for the conformance test |

## Conformance test

The conformance test checks the obligations of the integration contract
against the starter with its own test issuer, without a CEA account:

```sh
npx @initia-group/cea-conformance
```

It reads [`cea-conformance.json`](cea-conformance.json) and starts the
starter with `npm start`. Keep it passing as you build your application on
the starter, also in your CI.

## Before production

The starter keeps sessions, logout tokens and refresh locks in the memory of
one process: a restart signs everyone out and several instances share
nothing. Before production, replace the development storage, add TLS and
review the remaining points in the relying-party library's
[Production](https://github.com/initia-group/cea-integration/blob/main/packages/relying-party/README.md#production) section.
