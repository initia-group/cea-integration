import { maximumSignInLifetimeSeconds } from '@initia-group/cea-conformance';
import type { McpServer } from '@modelcontextprotocol/server';
import { dailyInvitationLimitRule } from './cea-api.js';
import { implementedContractVersion, integrationContract, obligationChecklist } from './contract.js';
import { realSignInGuidance } from './integration-tools.js';
import { projectLinkFileName } from './project-link.js';
import type { Settings } from './settings.js';
import { managementUrl } from './url.js';

const applicationIdRule =
  '3 to 40 characters: lowercase letters, digits and single hyphens, starting with a letter and not ending with a hyphen';

function userMessage(text: string) {
  return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] };
}

/** Step 1 (decided 2026-12-16, docs/specs/third-party-integration-mcp.md). */
export function registerPromptText(ceaBaseUrl: string): string {
  return `Register this project's application with CEA (${ceaBaseUrl}) and submit it for review. This is step 1 of the CEA integration; step 2 (implementation and conformance test) starts only after a platform administrator approved the application.

Work through these steps with me and ask before anything is submitted:

1. Call \`get_account\`. When I am signed out, call \`sign_in\`; it opens my browser. If I have no CEA account yet, I choose "Register" on the CEA sign-in page and verify my e-mail address; that is the only step I must do myself.
2. Propose an application ID derived from the project, for example its package or repository name. The ID has ${applicationIdRule}. Explain that it becomes part of the client ID \`app-<application ID>\` and cannot change later, so it should last. Propose an application name as well.
3. Recommend a **confidential client** whenever the application has a backend that can keep a secret: only a confidential client receives back-channel logout, so CEA's access decisions end its sessions promptly. Choose a **public client** only for a browser-only application and only after warning me: a public client receives no back-channel logout, access then ends only when its current access token expires (up to 5 minutes on the production pilot), and the client type cannot change once provisioning has started; another client type requires a new application.
4. Redirect URIs: register the production \`https\` callback URIs **and** \`http://localhost:<port>/...\` callback URIs for local development next to them, so that I can sign in locally after approval. Add post-logout redirect URIs and a start URL if the application has them.
5. For a confidential client, the back-channel logout URL must be the **public \`https\` URL of the production backend** with a DNS host name (no IP address, no \`localhost\`); CEA refuses other URLs, and the production pilot cannot deliver logouts to a locally running application. While all redirect URIs are loopback addresses (\`localhost\`, \`127.0.0.1\`, \`[::1]\`), leave the back-channel logout URL out and never invent one; it becomes required as soon as one redirect URI is not a loopback address. A public client has no back-channel logout URL; web origins are only for public clients.
6. Always ask me for the **registration policy**; never choose it silently. Explain both options: **Open** (\`open\`): every person with a CEA account can register for the application by confirming it themselves. **Invitation only** (\`invitationOnly\`): only people the owner invites by e-mail address get access; others can request access, and the owner decides in the CEA management UI. Recommend Invitation only for internal tools, for example a dashboard for a team or a few people, and Open for applications meant for everyone. The policy needs no review and can change later with \`change_registration_policy\`, except while the application is archived or rejected.
7. Call \`validate_oidc_configuration\` with the application ID, name, OIDC configuration and registration policy. Fix every reported problem, then show me the final values and wait for my confirmation.
8. Call \`submit_application\` with the chosen registration policy. It records the CEA base URL and the application ID in \`${projectLinkFileName}\` in the project root; that file contains no secret and can be committed. Explain CEA's structured errors in plain words and correct the input if CEA rejects it. Two refusals need me in the CEA management UI, because the MCP server cannot archive applications or accept the data processing agreement; pass on their \`nextSteps\` and do not retry before I have acted:
   - \`applicationLimitReached\`: my account already has the maximum number of applications (archived and rejected applications do not count). I archive an application I no longer need at ${managementUrl(ceaBaseUrl, '/applications')} to free a slot; then call \`submit_application\` again.
   - \`dataProcessingAgreementRequired\`: my account has not accepted the current data processing agreement (AVV) of CEA. I open ${managementUrl(ceaBaseUrl, '/applications/new')} and accept it there; then call \`submit_application\` again.
9. Finish by stating clearly: the application is **In Review**; a platform administrator decides manually and CEA e-mails me the decision; I can check the outcome any time with the \`status\` prompt; step 2 begins after approval. Name the registration policy it was submitted with.

Background: the integration contract (resource \`cea://integration-contract\`, version ${implementedContractVersion}) and the obligation checklists \`cea://obligations/confidential\` and \`cea://obligations/public\`.`;
}

export function statusPromptText(): string {
  return `Show where this project's CEA application stands.

1. Call \`get_application_status\`. It reads the application ID from \`${projectLinkFileName}\`; when that file is missing, ask me for the application ID. When I am signed out, call \`sign_in\` first.
2. Report the review status, the review reason (if any), the availability and the technical activation in plain words, and pass on the \`nextSteps\` of the result.
3. On **Changes Required**: quote the review reason, offer to edit the application and resubmit it. With my agreement, change the name or OIDC configuration, call \`validate_oidc_configuration\`, then \`resubmit_application\`; afterwards the application is In Review again.
4. On **Rejected**: explain that rejection is final; the application cannot be resubmitted, and I may submit a new application with another ID through the \`register\` prompt.
5. On **In Review**: a platform administrator decides manually and CEA e-mails me the decision; check again later.
6. While the application is neither archived nor rejected, \`update_oidc_configuration\` changes its OIDC configuration, for example to add redirect URIs. The client type cannot change once provisioning has started. \`change_registration_policy\` switches between Open and Invitation only without a review.`;
}

/** The TypeScript relying-party library (#273); its README on npm is the documentation an external developer can open. */
export const relyingPartyLibrary = '@initia-group/cea-relying-party';
export const relyingPartyLibraryUrl = 'https://www.npmjs.com/package/@initia-group/cea-relying-party';

/**
 * The TypeScript reference application on the default branch of the public release mirror, which always holds the
 * latest release (product decision of 2026-12-18, #320).
 */
export const referenceApplicationUrl = 'https://github.com/initia-group/cea-integration/tree/main/apps/example';

/** Product decision of 2026-12-18 (#314): version 0.1.0 verifies public clients only with a server-driven sign-in. */
const browserOnlyLimitation = 'The conformance test verifies a public client only with a server-driven sign-in (backend for frontend). For a browser-only application (single-page application), which it cannot verify automatically, do not run `run_conformance_test` in a loop: report to me that the application cannot be verified automatically and continue with the obligation checklist `cea://obligations/public`, checking each item in the code.';

/** Step 2 (decided 2026-12-16, docs/specs/third-party-integration-mcp.md). */
export function integratePromptText(ceaBaseUrl: string): string {
  return `Integrate this project's application with CEA (${ceaBaseUrl}). This is step 2: it places the client secret, implements the CEA integration and verifies it with the conformance test.

1. Call \`get_account\`; when I am signed out, call \`sign_in\`. Then call \`get_application_status\` (it reads \`${projectLinkFileName}\`).
2. Step 2 needs the application **Approved, Enabled and technically Active**. Call \`prepare_integration\`. If it answers \`preconditionsNotMet\`, tell me which precondition is missing and the review reason, and stop: I start step 2 again later.
3. \`prepare_integration\` makes sure Git ignores the environment file (\`.env\` in the project root by default; pass \`environmentFile\` only if the project already uses another file), generates the client secret and writes the issuer, the client ID and the client secret into that file. Never read, print or copy the client secret, not even from the environment file; the application reads it from its environment.
   - \`rotationConfirmationRequired\`: for a confidential client every secret generation needs my confirmation, also the first one and also when the environment file holds no secret, because CEA keeps no secrets and cannot tell whether one is already in use elsewhere. Explain that generating a secret means a secret already in use elsewhere, for example in another project or a deployed environment, stops working at once and must be replaced in every environment that uses it. Call again with \`confirmRotation: true\` only after I explicitly confirmed.
   - \`secretOutcomeUnknown\`: the answer was lost; do not retry. Tell me that CEA may have rotated the secret and that the environment file is unchanged, and wait for my decision.
4. Read the obligations of the client type (resource \`cea://obligations/confidential\` or \`cea://obligations/public\`) and the integration contract (\`cea://integration-contract\`, version ${implementedContractVersion}). Implement every obligation:
   - **TypeScript** projects: use the library \`${relyingPartyLibrary}\` (\`npm install ${relyingPartyLibrary}\`, documentation ${relyingPartyLibraryUrl}) for the CEA-specific logic of a confidential client instead of writing it by hand: token validation, sign-in, single-flight refresh with rotation, back-channel logout and the version-boundary rule; the project adds only its HTTP framework, cookies and views. Replace its development-only in-memory session store, replay ledger and lock (\`createDevelopmentMemory*\`) for production: a project with PostgreSQL uses the library's PostgreSQL implementations from \`${relyingPartyLibrary}/postgres\` with its own \`pg\` pool, adds the exported table SQL to its own migrations, passes an encryption key for tokens at rest from its secret storage and calls the purge function regularly (README section "Production"); other projects build shared, durable implementations of \`SessionStore\`, \`ReplayLedger\` and \`Lock\`. Follow the reference application ${referenceApplicationUrl}, which uses the library, as example, with its production checklist of the demo shortcuts it takes that production code must replace. A public client implements the obligations with its OIDC library, like other languages.
   - **Other languages**: implement the language-neutral obligations of \`cea://obligations/confidential\` or \`cea://obligations/public\` with the stack's OIDC library; the reference application ${referenceApplicationUrl} shows the CEA-specific parts (refresh serialization with rotation, idempotent back-channel logout by \`sid\` or \`sub\`, the version-boundary rule).
   The application reads issuer, client ID and client secret from its environment; values already set in the process environment must win over the environment file, because the conformance test starts the application with its own values.
5. Call \`run_conformance_test\`. Without \`cea-conformance.json\` in the project, pass \`configuration\`: client type, the command that starts the application in the foreground, its local base URL, the paths of readiness, sign-in, callback, a protected resource and, for a confidential client, back-channel logout, and \`signInLifetimeSeconds\`: the lifetime of a started sign-in, at most ${maximumSignInLifetimeSeconds} seconds, that the start command configures for the test (the check of an expired state is skipped without it); the file is created in the project. The test needs no CEA account and contacts no CEA.
6. For each failed or skipped check, read its obligation, contract section, observations and hint, fix the code and run \`run_conformance_test\` again until the report passes. Report success only then. ${browserOnlyLimitation}
7. When \`get_application_status\` shows the application Active and Invitation only (\`registrationPolicy: invitationOnly\`), offer to invite the people who should use it with \`invite_to_application\`, one e-mail address at a time and only addresses I name (${dailyInvitationLimitRule}). Point out that the owner already has access to the application without an invitation, so I can sign in myself right away. \`list_application_access\` shows everyone with access and their status; \`withdraw_invitation\` corrects a mistyped address while the person is still invited. Accepting or declining access requests, blocking, restoring and resending invitations stay in the CEA management UI at ${managementUrl(ceaBaseUrl, '/applications')}.
8. Finish with the result and how to try a real sign-in against CEA: ${realSignInGuidance(ceaBaseUrl)}`;
}

export function verifyPromptText(): string {
  return `Rerun the CEA conformance test of this project and fix its findings, for example after a code change.

1. Call \`run_conformance_test\` (it reads \`cea-conformance.json\` in the project root). Do not call prepare_integration; the client secret stays as it is.
2. If the report has an \`error\` (the application did not start, another process already answered at its readiness URL, or it exited during the run), check the start command, the base URL and the readiness path of \`cea-conformance.json\` and the application output in the report.
3. For each failed or skipped check, use its obligation, contractSection (the URL of the section in the integration contract of the public release mirror), contractSectionHeading, observations and hint; read that section, the one headed contractSectionHeading in \`cea://integration-contract\`, fix the code and run the test again until the report passes. ${browserOnlyLimitation}
4. Report the verdict and the summary, naming each obligation that was fixed.`;
}

/** The integration contract and checklists as resources; the prompts of both steps. */
export function registerKnowledge(server: McpServer, settings: Settings): void {
  server.registerResource('integration-contract', 'cea://integration-contract', {
    title: `CEA integration contract ${implementedContractVersion}`,
    description: 'Everything an application integrated with CEA relies on and must do, with stable obligation identifiers.',
    mimeType: 'text/markdown',
  }, (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: integrationContract }] }));

  for (const clientType of ['confidential', 'public'] as const) {
    server.registerResource(`obligations-${clientType}`, `cea://obligations/${clientType}`, {
      title: `CEA obligations of a ${clientType} client`,
      description: `Checklist of the integration-contract obligations that apply to a ${clientType} client.`,
      mimeType: 'text/markdown',
    }, (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: obligationChecklist(clientType) }] }));
  }

  server.registerPrompt('register', {
    title: 'Register an application with CEA (step 1)',
    description: 'Sign in, choose the application ID, name and OIDC configuration, validate and submit the application for review.',
  }, () => userMessage(registerPromptText(settings.ceaBaseUrl)));

  server.registerPrompt('status', {
    title: 'Show the CEA application status',
    description: 'Review status, review reason, availability and technical activation; edit and resubmit on Changes Required.',
  }, () => userMessage(statusPromptText()));

  server.registerPrompt('integrate', {
    title: 'Integrate the application with CEA (step 2)',
    description: 'After approval: check the preconditions, place the client secret, implement the CEA obligations and run the conformance test until it passes.',
  }, () => userMessage(integratePromptText(settings.ceaBaseUrl)));

  server.registerPrompt('verify', {
    title: 'Rerun the CEA conformance test',
    description: 'Run only the conformance test again and fix its findings, for example after a code change.',
  }, () => userMessage(verifyPromptText()));
}
