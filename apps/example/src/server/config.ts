import { defaultClockToleranceSeconds, defaultSignInLifetimeMs, isLoopback } from '@initia-group/cea-relying-party';

/**
 * Configuration of the local reference application. The client ID and secret
 * come from an application submitted and approved through CEA; the secret is
 * the one its owner generated. Nothing here is a development fixture. Origin,
 * port and issuer default to the local CEA environment.
 */
interface ExampleConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Origin the browser uses; the registered redirect URI is `${publicOrigin}/auth/callback`. */
  readonly publicOrigin: string;
  /** Port the server listens on, on the loopback interface. */
  readonly port: number;
  /** Tolerated clock skew between the identity provider and this backend. */
  readonly clockToleranceSeconds: number;
  /** How long a started sign-in can complete; the conformance run shortens it so that its expiry can be observed. */
  readonly signInLifetimeSeconds: number;
}

/** Default port; the callback registered for the local walkthrough names it. Keep scripts/development-environment.mjs in step. */
const defaultExamplePort = 4100;
const maximumClockToleranceSeconds = 300;
const maximumPendingSignInLifetimeSeconds = 3_600;

class ExampleConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExampleConfigError';
  }
}

function value(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name]?.trim();
  return raw === undefined || raw === '' ? undefined : raw;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = value(env, name);
  if (raw === undefined) return fallback;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new ExampleConfigError(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return parsed;
}

/** `https`, or `http` on a loopback host: a secure context for the `__Host-` cookies. */
function publicOriginOf(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ExampleConfigError('CEA_EXAMPLE_PUBLIC_ORIGIN must be an origin, for example https://app.example.com.');
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password || raw.endsWith('/')) {
    throw new ExampleConfigError('CEA_EXAMPLE_PUBLIC_ORIGIN must be an origin, for example https://app.example.com.');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new ExampleConfigError('CEA_EXAMPLE_PUBLIC_ORIGIN must use https, or http on a loopback host.');
  }
  return url.origin;
}

export function readExampleConfig(env: NodeJS.ProcessEnv): ExampleConfig {
  const keycloakPort = value(env, 'CEA_KEYCLOAK_PORT') ?? '58080';
  const issuer = value(env, 'CEA_EXAMPLE_ISSUER') ?? `http://localhost:${keycloakPort}/realms/cea`;
  const clientId = value(env, 'CEA_EXAMPLE_CLIENT_ID');
  const clientSecret = value(env, 'CEA_EXAMPLE_CLIENT_SECRET');
  const missing = [
    ...(clientId === undefined ? ['CEA_EXAMPLE_CLIENT_ID'] : []),
    ...(clientSecret === undefined ? ['CEA_EXAMPLE_CLIENT_SECRET'] : []),
  ];
  if (missing.length > 0) {
    throw new ExampleConfigError(
      `Missing ${missing.join(' and ')}. Register and approve a confidential application in CEA, ` +
      'generate its client secret as the owner and set both values in the shell or the root .env file ' +
      '(see apps/example/README.md).',
    );
  }
  let issuerUrl: URL;
  try {
    issuerUrl = new URL(issuer);
  } catch {
    throw new ExampleConfigError('CEA_EXAMPLE_ISSUER must be an absolute URL.');
  }
  // The reference application is a local demonstration: plain HTTP is accepted
  // only for a loopback issuer, never for a remote identity provider.
  if (issuerUrl.protocol !== 'https:' && !(issuerUrl.protocol === 'http:' && isLoopback(issuerUrl.hostname))) {
    throw new ExampleConfigError('CEA_EXAMPLE_ISSUER must use https, or http on a loopback host.');
  }
  const port = integer(env, 'CEA_EXAMPLE_PORT', defaultExamplePort, 1, 65_535);
  return {
    issuer,
    clientId: clientId!,
    clientSecret: clientSecret!,
    publicOrigin: publicOriginOf(value(env, 'CEA_EXAMPLE_PUBLIC_ORIGIN') ?? `http://localhost:${port}`),
    port,
    clockToleranceSeconds: integer(env, 'CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS', defaultClockToleranceSeconds,
      0, maximumClockToleranceSeconds),
    signInLifetimeSeconds: integer(env, 'CEA_EXAMPLE_SIGN_IN_LIFETIME_SECONDS', defaultSignInLifetimeMs / 1_000,
      1, maximumPendingSignInLifetimeSeconds),
  };
}
