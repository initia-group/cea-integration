import { readFileSync } from 'node:fs';

/** The package version, read from the package manifest next to src/ and dist/. */
export const serverVersion: string = (JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string }).version;

export { implementedContractVersion } from './contract.js';
