import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { ClientType } from './contract.js';

/** Default file name of the conformance configuration in the developer's project. */
export const configFileName = 'cea-conformance.json';

/**
 * Environment variables the conformance test sets for the started application,
 * unless the configuration names others.
 */
export const defaultEnvironmentNames = {
  issuer: 'CEA_ISSUER',
  clientId: 'CEA_CLIENT_ID',
  clientSecret: 'CEA_CLIENT_SECRET',
} as const;

export type EnvironmentRole = keyof typeof defaultEnvironmentNames;

/**
 * How the conformance test starts and reaches the application. Paths are
 * relative to `baseUrl`; the redirect URI is `baseUrl` + `paths.callback`.
 */
export interface ConformanceConfig {
  readonly clientType: ClientType;
  /** Shell command that starts the application in the foreground. */
  readonly startCommand: string;
  /** Origin the browser uses, for example `http://localhost:3000`. */
  readonly baseUrl: string;
  readonly paths: {
    /** Answers 2xx once the application accepts requests. */
    readonly readiness: string;
    /** `GET` starts a sign-in and redirects to the authorization endpoint. */
    readonly signIn: string;
    readonly callback: string;
    /** `GET` answers 2xx only within a signed-in session. */
    readonly protectedResource: string;
    /** Confidential clients only. */
    readonly backChannelLogout?: string;
  };
  /** Names of the environment variables the application reads. */
  readonly environment: Readonly<Record<EnvironmentRole, string>>;
  /**
   * How long a started sign-in of the application can complete, as the
   * application is configured during the test; the check of an expired
   * `state` waits this long. Absent, that check cannot run and is skipped.
   */
  readonly signInLifetimeSeconds?: number;
}

export class ConformanceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConformanceConfigError';
  }
}

/** The top-level keys of a configuration; any other key is a mistake, such as a misspelt optional key. */
const configurationKeys: ReadonlySet<string> =
  new Set(['clientType', 'startCommand', 'baseUrl', 'paths', 'environment', 'signInLifetimeSeconds']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function text(source: Record<string, unknown>, name: string, at = name): string {
  const value = source[name];
  if (typeof value !== 'string' || value.trim() === '') throw new ConformanceConfigError(`${at} must be a non-empty string.`);
  return value;
}

function path(source: Record<string, unknown>, name: string): string {
  const value = text(source, name, `paths.${name}`);
  if (!value.startsWith('/') || value.startsWith('//')) {
    throw new ConformanceConfigError(`paths.${name} must be an absolute path such as /auth/callback.`);
  }
  return value;
}

/**
 * Validates a parsed configuration file. An unknown top-level key is an error,
 * so that a misspelt optional key does not silently drop a check. `paths.signOut`,
 * required by earlier versions, is no longer used: no check exercises local
 * sign-out, because the contract sets no obligation for it. Configurations that
 * still carry it stay valid; it is ignored like any other unknown path (#291).
 */
export function parseConformanceConfig(raw: unknown): ConformanceConfig {
  if (!isRecord(raw)) throw new ConformanceConfigError('The configuration must be a JSON object.');
  for (const key of Object.keys(raw)) {
    if (!configurationKeys.has(key)) throw new ConformanceConfigError(`${key} is not a configuration key.`);
  }
  const clientType = raw['clientType'];
  if (clientType !== 'confidential' && clientType !== 'public') {
    throw new ConformanceConfigError('clientType must be "confidential" or "public".');
  }
  const startCommand = text(raw, 'startCommand');
  let baseUrl: URL;
  try {
    baseUrl = new URL(text(raw, 'baseUrl'));
  } catch (failure) {
    if (failure instanceof ConformanceConfigError) throw failure;
    throw new ConformanceConfigError('baseUrl must be an absolute URL.');
  }
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.pathname !== '/' || baseUrl.search || baseUrl.hash) {
    throw new ConformanceConfigError('baseUrl must be an http or https origin without path, for example http://localhost:3000.');
  }
  const paths = raw['paths'];
  if (!isRecord(paths)) throw new ConformanceConfigError('paths must be an object.');
  const backChannelLogout = paths['backChannelLogout'];
  if (clientType === 'confidential' && backChannelLogout === undefined) {
    throw new ConformanceConfigError('paths.backChannelLogout is required for a confidential client.');
  }
  if (clientType === 'public' && backChannelLogout !== undefined) {
    throw new ConformanceConfigError('paths.backChannelLogout is not allowed for a public client.');
  }
  const environment = raw['environment'] ?? {};
  if (!isRecord(environment)) throw new ConformanceConfigError('environment must be an object.');
  const names = Object.fromEntries(Object.entries(defaultEnvironmentNames).map(([role, fallback]) => {
    const name = environment[role] ?? fallback;
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new ConformanceConfigError(`environment.${role} must be an environment variable name.`);
    }
    return [role, name];
  })) as Record<EnvironmentRole, string>;
  for (const key of Object.keys(environment)) {
    if (!(key in defaultEnvironmentNames)) throw new ConformanceConfigError(`environment.${key} is unknown.`);
  }
  // The test sets each variable for the application; two roles in one variable would overwrite each other.
  const roles: readonly EnvironmentRole[] = clientType === 'confidential' ? ['issuer', 'clientId', 'clientSecret'] : ['issuer', 'clientId'];
  roles.forEach((role, index) => {
    const earlier = roles.slice(0, index).find((other) => names[other] === names[role]);
    if (earlier !== undefined) {
      throw new ConformanceConfigError(`environment.${earlier} and environment.${role} name the same variable ${names[role]}.`);
    }
  });
  const signInLifetimeSeconds = raw['signInLifetimeSeconds'];
  if (signInLifetimeSeconds !== undefined &&
    (typeof signInLifetimeSeconds !== 'number' || !Number.isSafeInteger(signInLifetimeSeconds) || signInLifetimeSeconds < 1)) {
    throw new ConformanceConfigError('signInLifetimeSeconds must be a positive whole number of seconds.');
  }
  return {
    clientType,
    startCommand,
    baseUrl: baseUrl.origin,
    paths: {
      readiness: path(paths, 'readiness'),
      signIn: path(paths, 'signIn'),
      callback: path(paths, 'callback'),
      protectedResource: path(paths, 'protectedResource'),
      ...(clientType === 'confidential' ? { backChannelLogout: path(paths, 'backChannelLogout') } : {}),
    },
    environment: names,
    ...(signInLifetimeSeconds === undefined ? {} : { signInLifetimeSeconds }),
  };
}

/**
 * Reads a configuration file. The start command runs in the file's directory.
 */
export async function loadConformanceConfig(file: string): Promise<{ config: ConformanceConfig; directory: string }> {
  const location = resolve(file);
  let contents: string;
  try {
    contents = await readFile(location, 'utf8');
  } catch {
    throw new ConformanceConfigError(`Cannot read the conformance configuration ${location}.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch {
    throw new ConformanceConfigError(`${location} is not valid JSON.`);
  }
  return { config: parseConformanceConfig(raw), directory: dirname(location) };
}
