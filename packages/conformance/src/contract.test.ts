import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contractVersion, obligations } from './contract.js';

// docs/integration-contract.md is the single source of the obligations; this
// package names them and must never disagree with it.
const contract = readFileSync(new URL('../../../docs/integration-contract.md', import.meta.url), 'utf8');

const anchorOf = (heading: string): string =>
  heading.toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replaceAll(' ', '-');

/** The second-level sections of a contract text by heading. */
const sectionsOf = (text: string): { heading: string; text: string }[] =>
  text.split(/^## /m).slice(1).map((section) => ({ heading: section.split('\n')[0]!.trim(), text: section }));

describe('the obligations the conformance test checks', () => {
  it('state the version of the integration contract', () => {
    expect(contract).toContain(`Contract version: **${contractVersion}**`);
  });

  it.each(Object.values(obligations))('$id is listed in the contract index with its title and client profile', (obligation) => {
    const row = contract.split('\n').find((line) => line.startsWith(`| \`${obligation.id}\` |`));
    expect(row, `${obligation.id} is missing from the obligation index`).toBeDefined();
    const [, , title, appliesTo] = row!.split('|').map((cell) => cell.trim());
    expect(title).toBe(obligation.title);
    expect(appliesTo!.startsWith('Confidential') ? ['confidential'] : ['confidential', 'public'])
      .toEqual(obligation.clientTypes);
  });

  it.each(Object.values(obligations))('$id is defined in the section its references name', (obligation) => {
    const [, anchor] = obligation.section.split('#');
    const section = sectionsOf(contract).find(({ heading }) => anchorOf(heading) === anchor);
    expect(section, `section #${anchor}`).toBeDefined();
    expect(section!.heading).toBe(obligation.sectionHeading);
    expect(section!.text).toContain(`**\`${obligation.id}\`**`);
  });

  it.each(Object.values(obligations))('$id names its section in the contract on the public mirror\'s default branch', (obligation) => {
    const anchor = anchorOf(obligation.sectionHeading);
    expect(obligation.section).toBe(
      `https://github.com/initia-group/cea-integration/blob/main/docs/integration-contract.md#${anchor}`);
  });
});
