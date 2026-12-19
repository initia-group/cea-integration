// The integration contract shipped in the npm packages as dist/integration-contract.md (#311). Its
// single source is docs/integration-contract.md, whose relative links point into the repository and
// break in an installed package: a link to another document becomes plain text naming the document
// by its repository path; links within the contract and absolute links stay. The build fails while a
// link of the shipped copy points outside it or names no heading of the contract. Imports Node.js
// built-ins only.
import { readFileSync, writeFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const contractSource = 'docs/integration-contract.md';

const absolute = /^[a-z][a-z0-9+.-]*:/i;
const inlineLink = /(?<!!)\[([^\]]+)\]\(([^)\s]+)\)/g;

/** The shipped copy of the contract text: relative links into the repository become plain text. */
export function shippedContract(markdown, source = contractSource) {
  return markdown.replace(inlineLink, (link, text, target) => {
    if (target.startsWith('#') || absolute.test(target)) return link;
    return `${text} (\`${posix.join(posix.dirname(source), target)}\` in the CEA repository)`;
  });
}

/** GitHub's heading anchors: lower case, punctuation removed, spaces as hyphens, repeats numbered. */
export function headingAnchors(markdown) {
  const anchors = new Set();
  const seen = new Map();
  for (const [, heading] of markdown.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const slug = heading.replace(/[`*_]|<[^>]*>/g, '').toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  }
  return anchors;
}

/** Links of the shipped copy that break outside the repository: relative ones and unknown anchors. */
export function brokenLinks(markdown) {
  const anchors = headingAnchors(markdown);
  const targets = [
    ...[...markdown.matchAll(inlineLink)].map(match => match[2]),
    ...[...markdown.matchAll(/^\s*\[[^\]]+\]:\s*(\S+)/gm)].map(match => match[1]),
    ...[...markdown.matchAll(/\b(?:href|src)="([^"]*)"/g)].map(match => match[1]),
  ];
  const problems = [];
  for (const target of targets) {
    if (absolute.test(target)) continue;
    if (!target.startsWith('#')) problems.push(`link ${target} points outside the shipped contract`);
    else if (!anchors.has(decodeURIComponent(target.slice(1)))) problems.push(`link ${target} names no heading of the contract`);
  }
  return problems;
}

/** Writes the shipped copy to `destination`; throws instead when a link of it would break. */
export function writeShippedContract(destination, { source = readFileSync(resolve(root, contractSource), 'utf8') } = {}) {
  const shipped = shippedContract(source);
  const problems = brokenLinks(shipped);
  if (problems.length > 0) throw new Error(`The shipped integration contract has broken links:\n${problems.join('\n')}`);
  writeFileSync(destination, shipped);
}
