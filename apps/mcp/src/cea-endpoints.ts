import { CeaMcpError } from './errors.js';
import { parseUrl } from './url.js';

/** CEA's public integration metadata (`GET <base URL>/public-api/integration`). */
export type IntegrationMetadata = {
  readonly issuer: string;
  readonly apiUrl: string;
  readonly mcpClientId: string;
  readonly contractVersion: string;
};

/** The issuer's endpoints the MCP server uses, from its discovery document. */
export type IssuerEndpoints = {
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly endSessionEndpoint: string | undefined;
};

const timeout = 10_000;
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/** `https`, or `http` on a loopback host, without credentials or fragment. */
function trusted(value: unknown, what: string): string {
  const url = typeof value === 'string' ? parseUrl(value) : null;
  if (url === null || url.username !== '' || url.password !== '' || url.hash !== '' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackHosts.has(url.hostname)))) {
    throw new CeaMcpError('ceaUnavailable', `CEA published an unusable ${what}.`);
  }
  return url.href;
}

export async function fetchJson(url: string, what: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { accept: 'application/json' } });
  } catch {
    throw new CeaMcpError('ceaUnavailable', `${what} is not reachable at ${new URL(url).origin}. Check the CEA base URL and your connection.`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new CeaMcpError('ceaUnavailable', `${what} answered HTTP ${response.status}.`);
  }
  try {
    return await response.json() as Record<string, unknown>;
  } catch {
    throw new CeaMcpError('ceaUnavailable', `${what} answered with invalid JSON.`);
  }
}

export async function readIntegrationMetadata(ceaBaseUrl: string): Promise<IntegrationMetadata> {
  const body = await fetchJson(new URL('/public-api/integration', ceaBaseUrl).href, 'The CEA integration metadata');
  const { mcpClientId, contractVersion } = body;
  if (typeof mcpClientId !== 'string' || mcpClientId === '' || typeof contractVersion !== 'string') {
    throw new CeaMcpError('ceaUnavailable', 'CEA published incomplete integration metadata.');
  }
  trusted(body['issuer'], 'issuer');
  // The issuer is compared literally with the tokens' `iss`; keep it unchanged.
  return { issuer: body['issuer'] as string, apiUrl: trusted(body['apiUrl'], 'API URL'), mcpClientId, contractVersion };
}

/** Discovers the issuer's endpoints; the document must name exactly the expected issuer. */
export async function discoverIssuer(issuer: string): Promise<IssuerEndpoints> {
  const body = await fetchJson(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, 'The CEA identity provider');
  if (body['issuer'] !== issuer) throw new CeaMcpError('ceaUnavailable', 'The identity provider names a different issuer than CEA.');
  const origin = new URL(issuer).origin;
  const endpoint = (name: string, required: boolean) => {
    if (body[name] === undefined && !required) return undefined;
    const url = trusted(body[name], name);
    if (new URL(url).protocol === 'http:' && new URL(url).origin !== origin) {
      throw new CeaMcpError('ceaUnavailable', `The identity provider published an unusable ${name}.`);
    }
    return url;
  };
  return {
    authorizationEndpoint: endpoint('authorization_endpoint', true)!,
    tokenEndpoint: endpoint('token_endpoint', true)!,
    endSessionEndpoint: endpoint('end_session_endpoint', false),
  };
}
