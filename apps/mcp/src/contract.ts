import { readFileSync } from 'node:fs';

/**
 * The integration contract (docs/integration-contract.md), shipped next to
 * the compiled server by the build. It is the single source of the
 * obligations; the checklists below are derived from it.
 */
export const integrationContract: string = readFileSync(new URL('./integration-contract.md', import.meta.url), 'utf8');

const version = /^Contract version: \*\*(\d+\.\d+\.\d+)\*\*/m.exec(integrationContract)?.[1];
if (version === undefined) throw new Error('The integration contract names no version');

/** The contract version this server implements: the version of the shipped contract. */
export const implementedContractVersion: string = version;

export type ClientType = 'confidential' | 'public';

export type Obligation = {
  readonly id: string;
  readonly title: string;
  readonly appliesTo: string;
  /** The normative text of the contract. */
  readonly text: string;
};

function parseObligations(contract: string): readonly Obligation[] {
  const index = contract.slice(contract.indexOf('## Obligation index'));
  const rows = [...index.matchAll(/^\| `(CEA-[A-Z]+-\d{2})` \| (.+?) \| (.+?) \|$/gm)];
  const texts = new Map([...contract.matchAll(/^- \*\*`(CEA-[A-Z]+-\d{2})`\*\* ([\s\S]+?)(?=\n- |\n\n|\n#)/gm)]
    .map((match) => [match[1] ?? '', (match[2] ?? '').replace(/\s*\n\s*/g, ' ').trim()]));
  return rows.map((row) => {
    const id = row[1] ?? '';
    const text = texts.get(id);
    if (text === undefined) throw new Error(`The integration contract has no text for ${id}`);
    return { id, title: row[2] ?? '', appliesTo: row[3] ?? '', text };
  });
}

export const obligations: readonly Obligation[] = parseObligations(integrationContract);
if (obligations.length === 0) throw new Error('The integration contract lists no obligations');

/** Confidential clients meet every obligation; public clients those the index marks "Both". */
export function obligationsFor(clientType: ClientType): readonly Obligation[] {
  return clientType === 'confidential' ? obligations : obligations.filter((obligation) => obligation.appliesTo.startsWith('Both'));
}

/** A checklist of the obligations of one client type, in Markdown. */
export function obligationChecklist(clientType: ClientType): string {
  const heading = clientType === 'confidential' ? 'Confidential client' : 'Public client';
  const note = clientType === 'public'
    ? '\nA public client receives no back-channel logout: access ends at the latest when its current access token expires, because CEA denies the refresh.\n' +
      '\nThe conformance test verifies a public client only with a server-driven sign-in (backend for frontend); a browser-only application (single-page application) cannot be verified automatically, so check it against this checklist.\n'
    : '';
  return [
    `# CEA obligations: ${heading}`,
    '',
    `Integration contract ${implementedContractVersion} (resource cea://integration-contract). Each item names its obligation identifier; the contract holds the full section.`,
    note,
    ...obligationsFor(clientType).map((obligation) => `- [ ] \`${obligation.id}\` **${obligation.title}.** ${obligation.text}`),
    '',
  ].join('\n');
}
