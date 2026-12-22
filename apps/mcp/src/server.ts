import { McpServer } from '@modelcontextprotocol/server';
import { createCeaApi, readAccount } from './cea-api.js';
import { createCredentialStore } from './credentials.js';
import { createOwnerSession, signInTimeoutMs } from './owner-session.js';
import type { Settings } from './settings.js';
import { registerKnowledge } from './knowledge.js';
import { registerApplicationTools } from './application-tools.js';
import { registerIntegrationTools } from './integration-tools.js';
import { registerAccessTools } from './access-tools.js';
import { serverVersion, implementedContractVersion } from './version.js';
import { toolRegistration } from './tool-result.js';
import { withProgress } from './progress.js';

/** The CEA MCP server: owner sign-in, both steps of the integration and the integration contract. */
export function createCeaMcpServer(settings: Settings, log: (message: string) => void): McpServer {
  const server = new McpServer(
    { name: 'cea', title: 'CEA', version: serverVersion },
    {
      instructions:
        `Registers an application with CEA (central authentication) and guides its OIDC integration (integration contract ${implementedContractVersion}). ` +
        `Use the prompts register and status (step 1), integrate (step 2) and verify (rerun the conformance test). Tools act for the signed-in application owner at ${settings.ceaBaseUrl}; ` +
        'tokens and client secrets never appear in tool results.',
    },
  );
  const session = createOwnerSession({
    ceaBaseUrl: settings.ceaBaseUrl,
    store: createCredentialStore(settings.configDirectory),
    browser: settings.browser,
    readAccount,
    log,
  });
  const api = createCeaApi(session);
  const ceaBaseUrl = settings.ceaBaseUrl;
  const register = toolRegistration(server, log);
  register('sign_in', {
    title: 'Sign in to CEA',
    description:
      'Signs the application owner in to CEA: opens the browser at the CEA sign-in page and waits up to 5 minutes until the sign-in is completed there. ' +
      'Without a CEA account, the person chooses "Register" on that page and verifies the e-mail address first. ' +
      'The sign-in stays valid across sessions until sign_out or until the central CEA session ends.',
    annotations: { openWorldHint: true },
  }, async (_input, context) => ({
    status: 'signedIn',
    ceaBaseUrl,
    account: await withProgress(context, settings.progressIntervalMs,
      (seconds) => `Waiting for the sign-in in the browser (${seconds} s of at most ${signInTimeoutMs / 1_000} s)`, () => session.signIn()),
  }));

  register('sign_out', {
    title: 'Sign out of CEA',
    description: 'Deletes the stored CEA credential from this computer and ends the CEA sign-in session.',
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, async () => ({ status: 'signedOut', ceaBaseUrl, ...await session.signOut() }));

  register('get_account', {
    title: 'Show the signed-in CEA account',
    description: 'Shows whether the owner is signed in to CEA and with which account; asks CEA whether the sign-in is still valid.',
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async () => {
    const stored = await session.storedAccount();
    if (stored === undefined) return { status: 'signedOut', ceaBaseUrl };
    const data = await api.request<{ viewer: { identity: { accountId: string } } }>('{ viewer { identity { accountId } } }');
    return { status: 'signedIn', ceaBaseUrl, account: { ...stored, accountId: data.viewer.identity.accountId } };
  });

  registerApplicationTools({ api, settings, register });
  registerIntegrationTools({ api, settings, register });
  registerAccessTools({ api, settings, register });
  registerKnowledge(server, settings);
  return server;
}
