/**
 * The URL `value` names, or null when it is no valid URL. Replaces
 * `URL.parse` (added in Node.js 22.1), because the MCP server does not use
 * it (#311); the packages' Node.js 22.12 minimum comes from `require()` of
 * ES modules.
 */
export function parseUrl(value: string): URL | null {
  return URL.canParse(value) ? new URL(value) : null;
}

/** A page of the CEA management UI, which runs at the CEA base URL. */
export function managementUrl(ceaBaseUrl: string, path: string): string {
  return new URL(path, ceaBaseUrl).href;
}
