import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeDirectories, startMcpServer, type McpSession } from './testing/harness.js';

// Prompts, resources and the tool surface need no CEA; the server targets the
// production pilot by default and contacts it only when a tool needs it.

const contract = readFileSync(new URL('../../../docs/integration-contract.md', import.meta.url), 'utf8');
let mcp: McpSession;

beforeAll(async () => { mcp = await startMcpServer(); });
afterAll(async () => {
  await mcp.close();
  removeDirectories();
});

function promptText(result: Awaited<ReturnType<McpSession['client']['getPrompt']>>): string {
  return result.messages.map((message) => (message.content.type === 'text' ? message.content.text : '')).join('\n');
}

async function resourceText(uri: string): Promise<string> {
  const { contents } = await mcp.client.readResource({ uri });
  return contents.map((content) => ('text' in content ? content.text : '')).join('');
}

describe('tool surface', () => {
  it('offers sign-in, the owner actions of both steps and the conformance test only: no archive, restore or administrator tool', async () => {
    const { tools } = await mcp.client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'change_registration_policy', 'get_account', 'get_application_status', 'invite_to_application', 'list_application_access',
      'prepare_integration', 'resubmit_application', 'run_conformance_test',
      'sign_in', 'sign_out', 'submit_application', 'update_oidc_configuration', 'validate_oidc_configuration', 'withdraw_invitation',
    ]);
  });

  it('applies the production pilot\'s rules: the back-channel logout URL must be public https', async () => {
    const validated = await mcp.call('validate_oidc_configuration', {
      oidcConfiguration: { clientType: 'confidential', redirectUris: ['http://localhost:3000/callback'], backChannelLogoutUrl: 'http://localhost:3000/logout' },
    });
    expect(validated.structured['problems']).toEqual([
      expect.objectContaining({ code: 'oidcBackChannelLogoutUrlInvalid', obligation: 'CEA-CFG-03' }),
    ]);
  });
  // Decision 2026-12-21 (#373): optional only while every redirect URI is a loopback address.
  it('lets a loopback-only confidential client omit the back-channel logout URL and requires it otherwise', async () => {
    const local = await mcp.call('validate_oidc_configuration', {
      oidcConfiguration: { clientType: 'confidential', redirectUris: ['http://localhost:3000/auth/callback'] },
    });
    expect(local.structured['problems']).toEqual([]);
    const mixed = await mcp.call('validate_oidc_configuration', {
      oidcConfiguration: {
        clientType: 'confidential',
        redirectUris: ['http://localhost:3000/auth/callback', 'https://app.example/auth/callback'],
      },
    });
    expect(mixed.structured['problems']).toEqual([
      expect.objectContaining({ code: 'oidcBackChannelLogoutUrlRequired', obligation: 'CEA-CFG-03' }),
    ]);
  });
});

describe('prompts', () => {
  it('lists register, status, integrate and verify', async () => {
    const { prompts } = await mcp.client.listPrompts();
    expect(prompts.map((prompt) => prompt.name).sort()).toEqual(['integrate', 'register', 'status', 'verify']);
  });

  it('integrate runs step 2: preconditions, secret, implementation by language and the conformance loop', async () => {
    const text = promptText(await mcp.client.getPrompt({ name: 'integrate' }));
    expect(text).toMatch(/Approved, Enabled and technically Active/);
    expect(text).toMatch(/prepare_integration/);
    expect(text).toMatch(/never read, print or copy the client secret/i);
    expect(text).toMatch(/confirmRotation: true[^\n]*only after I explicitly confirmed/);
    expect(text).toMatch(/rotationConfirmationRequired[^\n]*also the first one[^\n]*already in use elsewhere[^\n]*stops working at once and must be replaced in every environment/);
    expect(text).toMatch(/secretOutcomeUnknown[^\n]*do not retry/);
    expect(text).toMatch(/\*\*TypeScript\*\*[^\n]*reference application[^\n]*https:\/\/github\.com\/initia-group\/cea-integration\/tree\/main\/apps\/example\b/);
    expect(text).toMatch(/\*\*TypeScript\*\*[^\n]*`@initia-group\/cea-relying-party`[^\n]*npm install @initia-group\/cea-relying-party/);
    expect(text).toMatch(/\*\*TypeScript\*\*[^\n]*https:\/\/www\.npmjs\.com\/package\/@initia-group\/cea-relying-party[^\n]*development-only/);
    expect(text).toMatch(/\*\*TypeScript\*\*[^\n]*development-only[^\n]*PostgreSQL[^\n]*`@initia-group\/cea-relying-party\/postgres`[^\n]*table SQL[^\n]*encryption key[^\n]*purge/);
    expect(text).toMatch(/\*\*Other languages\*\*[^\n]*language-neutral obligations[^\n]*cea:\/\/obligations\/confidential/);
    expect(text).toMatch(/run_conformance_test[\s\S]*until (it|the report) passes/);
    expect(text).toMatch(/real sign-in against CEA/);
  });

  // Decision 2 of 2026-12-22 (docs/specs/mcp-access-management.md, #399).
  it('integrate offers invitations for an active invitation-only application and mentions the owner access', async () => {
    const text = promptText(await mcp.client.getPrompt({ name: 'integrate' }));
    expect(text).toMatch(/Active and Invitation only[^\n]*invite_to_application/);
    expect(text).toMatch(/owner already has access[^\n]*without an invitation/);
    expect(text).toMatch(/list_application_access[^\n]*withdraw_invitation/);
    expect(text).toMatch(/access requests[^\n]*block[^\n]*management UI/);
  });

  // Product decision of 2026-12-18 (#314): 0.1.0 verifies public clients only with a server-driven sign-in.
  it.each(['integrate', 'verify'])('%s reports that a browser-only application cannot be verified instead of looping on the test', async (name) => {
    const text = promptText(await mcp.client.getPrompt({ name }));
    expect(text).toMatch(/public client only with a server-driven sign-in \(backend for frontend\)/);
    expect(text).toMatch(/browser-only application \(single-page application\)[^\n]*do not run `run_conformance_test` in a loop[^\n]*report[^\n]*cannot be verified automatically[^\n]*continue with the obligation checklist `cea:\/\/obligations\/public`/);
  });

  it('verify reruns only the conformance test and guides fixing its findings', async () => {
    const text = promptText(await mcp.client.getPrompt({ name: 'verify' }));
    expect(text).toMatch(/run_conformance_test/);
    expect(text).toMatch(/obligation[^\n]*contractSection[^\n]*observations[^\n]*hint/);
    expect(text).toMatch(/Do not call prepare_integration/);
    expect(text).toMatch(/contractSection \(the URL of the section in the integration contract of the public release mirror\)[^\n]*contractSectionHeading/);
    expect(text).toMatch(/contractSectionHeading[^\n]*`cea:\/\/integration-contract`/);
    expect(text).not.toMatch(/github\.com/);
  });

  it('register runs step 1 with CEA\'s recommendations and ends In Review', async () => {
    const text = promptText(await mcp.client.getPrompt({ name: 'register' }));
    expect(text).toContain('https://cea.initia.group');
    expect(text).toMatch(/sign_in/);
    expect(text).toMatch(/becomes part of the client ID `app-<application ID>`/);
    expect(text).toMatch(/Recommend a \*\*confidential client\*\*/);
    expect(text).toMatch(/public client[^.]*only after warning me: a public client receives no back-channel logout/);
    expect(text).toMatch(/`http:\/\/localhost:<port>\/...` callback URIs for local development next to them/);
    expect(text).toMatch(/public `https` URL of the production backend/);
    // Decision 2026-12-21 (#373).
    expect(text).toMatch(/all redirect URIs are loopback addresses[^\n]*leave the back-channel logout URL out[^\n]*never invent one/);
    expect(text).toMatch(/validate_oidc_configuration[\s\S]*submit_application/);
    expect(text).toMatch(/\*\*In Review\*\*; a platform administrator decides manually/);
  });

  it('register asks for the registration policy, explains both options and recommends Invitation only for internal tools', async () => {
    const text = promptText(await mcp.client.getPrompt({ name: 'register' }));
    // Decision 1 of 2026-12-22 (docs/specs/mcp-access-management.md).
    expect(text).toMatch(/Always ask me for the \*\*registration policy\*\*; never choose it silently/);
    expect(text).toMatch(/\*\*Open\*\* \(`open`\): every person with a CEA account can register/);
    expect(text).toMatch(/\*\*Invitation only\*\* \(`invitationOnly`\): only people the owner invites/);
    expect(text).toMatch(/Recommend Invitation only for internal tools/);
    expect(text).toMatch(/change_registration_policy/);
    expect(text).toMatch(/registration policy[\s\S]*validate_oidc_configuration[^\n]*registration policy[\s\S]*submit_application` with the chosen registration policy/);
  });

  it('register explains the refusals that need the owner in the CEA management UI', async () => {
    const text = promptText(await mcp.client.getPrompt({ name: 'register' }));
    expect(text).toMatch(/`applicationLimitReached`[^\n]*archive an application[^\n]*https:\/\/cea\.initia\.group\/applications[^\n]*free a slot/);
    expect(text).toMatch(/`dataProcessingAgreementRequired`[^\n]*data processing agreement[^\n]*https:\/\/cea\.initia\.group\/applications\/new[^\n]*`submit_application` again/);
    expect(text).toMatch(/cannot archive applications or accept the data processing agreement/);
  });

  it('status covers review status and reason, availability and technical activation, resubmission and final rejection', async () => {
    const text = promptText(await mcp.client.getPrompt({ name: 'status' }));
    expect(text).toMatch(/review status, the review reason \(if any\), the availability and the technical activation/);
    expect(text).toMatch(/\*\*Changes Required\*\*[^\n]*resubmit_application/);
    expect(text).toMatch(/\*\*Rejected\*\*: explain that rejection is final/);
  });
});

describe('resources', () => {
  it('serves the integration contract it implements', async () => {
    const served = await resourceText('cea://integration-contract');
    // The shipped copy (#311): the contract's text, with its links into the repository as plain text.
    const lines = (text: string) => text.split('\n').filter((line) => !/\]\((?!#|https?:)/.test(line) && !/ in the CEA repository\)/.test(line));
    expect(lines(served)).toEqual(lines(contract));
    expect(served).toContain('Keycloak specification (`docs/specs/keycloak-identity-provider.md` in the CEA repository)');
    expect(served).not.toMatch(/\]\((?!#|https?:)/);
    const documentedVersion = /^Contract version: \*\*(\d+\.\d+\.\d+)\*\*/m.exec(contract)?.[1];
    expect(documentedVersion).toBeDefined();
    expect(mcp.client.getInstructions()).toContain(`integration contract ${documentedVersion}`);
  });

  it('serves a checklist of every obligation for confidential clients', async () => {
    const checklist = await resourceText('cea://obligations/confidential');
    const ids = [...contract.matchAll(/^\| `(CEA-[A-Z]+-\d{2})`/gm)].map((match) => match[1]);
    expect(ids).toHaveLength(31);
    for (const id of ids) expect(checklist).toContain(`- [ ] \`${id}\``);
    expect(checklist).toContain('must accept logout tokens at its registered back-channel logout URL');
    expect(checklist).not.toMatch(/browser-only application/);
  });

  it('serves the public-client profile of the contract without back-channel logout obligations', async () => {
    const checklist = await resourceText('cea://obligations/public');
    const items = [...checklist.matchAll(/^- \[ \] `(CEA-[A-Z]+-\d{2})`/gm)].map((match) => match[1]);
    expect(items).toEqual([
      'CEA-DISC-01', 'CEA-DISC-02', 'CEA-CFG-01', 'CEA-CFG-02', 'CEA-CFG-04',
      'CEA-SIGNIN-01', 'CEA-SIGNIN-02', 'CEA-SIGNIN-03', 'CEA-DENY-01', 'CEA-DENY-02',
      'CEA-TOKEN-01', 'CEA-TOKEN-02', 'CEA-TOKEN-03', 'CEA-TOKEN-04', 'CEA-TOKEN-05', 'CEA-TOKEN-06',
      'CEA-SESSION-01', 'CEA-REFRESH-01', 'CEA-REFRESH-02', 'CEA-REFRESH-03',
    ]);
    expect(checklist).toMatch(/receives no back-channel logout/);
    expect(checklist).toMatch(/conformance test verifies a public client only with a server-driven sign-in \(backend for frontend\)[^\n]*browser-only application \(single-page application\) cannot be verified automatically/);
  });
});
