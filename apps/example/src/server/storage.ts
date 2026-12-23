import type { PostgresStorageEncryptionKeys } from '@initia-group/cea-relying-party/postgres';

/**
 * Storage configuration of the reference application: the library's
 * PostgreSQL storage (`@initia-group/cea-relying-party/postgres`). The
 * database defaults to the application's own Compose database (compose.yaml);
 * the encryption key protects tokens and pending sign-ins at rest.
 */
interface StorageConfig {
  readonly databaseUrl: string;
  readonly encryptionKeys: Required<PostgresStorageEncryptionKeys>;
}

/** Port of the Compose database on 127.0.0.1 (compose.yaml); CEA uses 54329, the starter 54330. */
export const defaultPostgresPort = 54331;
export const databaseUrlVariable = 'CEA_EXAMPLE_DATABASE_URL';
export const encryptionKeyVariable = 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY';
export const cookieSecretVariable = 'CEA_EXAMPLE_COOKIE_SECRET';
const previousKeysVariable = 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY_PREVIOUS';
const keyBytes = 32;

class StorageConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageConfigError';
  }
}

function value(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name]?.trim();
  return raw === undefined || raw === '' ? undefined : raw;
}

/** 32 bytes, base64; anything else is undefined. */
function decodeKey(raw: string): Buffer | undefined {
  const key = Buffer.from(raw, 'base64');
  return key.length === keyBytes && key.toString('base64') === raw ? key : undefined;
}

/** The Compose database of compose.yaml on the given port. */
export const composeDatabaseUrl = (port: number): string =>
  `postgresql://cea_example:cea_example@127.0.0.1:${port}/cea_example`;

/** CEA_EXAMPLE_POSTGRES_PORT, default 54331: the port of the Compose database. */
export function composePostgresPort(env: NodeJS.ProcessEnv): number {
  const raw = value(env, 'CEA_EXAMPLE_POSTGRES_PORT');
  if (raw === undefined) return defaultPostgresPort;
  const port = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new StorageConfigError('CEA_EXAMPLE_POSTGRES_PORT must be an integer from 1 to 65535.');
  }
  return port;
}

/** A random encryption key or cookie-signing secret for the development environment file: 32 bytes, base64. */
export const generateSecret = (random: (size: number) => Buffer): string => random(keyBytes).toString('base64');

/** CEA_EXAMPLE_DATABASE_URL, by default the Compose database: all the migrate command needs. */
export const readDatabaseUrl = (env: NodeJS.ProcessEnv): string =>
  value(env, databaseUrlVariable) ?? composeDatabaseUrl(composePostgresPort(env));

export function readStorageConfig(env: NodeJS.ProcessEnv): StorageConfig {
  const databaseUrl = readDatabaseUrl(env);
  const rawKey = value(env, encryptionKeyVariable);
  if (rawKey === undefined) {
    throw new StorageConfigError(
      `Missing ${encryptionKeyVariable}. \`npm run dev\` in apps/example (or \`npm run dev:example\` in the CEA repository) ` +
      'generates one into the environment file; in production take it from secret storage (see apps/example/README.md).',
    );
  }
  const current = decodeKey(rawKey);
  if (current === undefined) throw new StorageConfigError(`${encryptionKeyVariable} must be 32 bytes, base64-encoded.`);
  const previous = (value(env, previousKeysVariable)?.split(',') ?? []).map((entry) => decodeKey(entry.trim()));
  if (previous.some((key) => key === undefined)) {
    throw new StorageConfigError(`${previousKeysVariable} must list keys of 32 bytes, base64-encoded, separated by commas.`);
  }
  return { databaseUrl, encryptionKeys: { current, previous: previous as Buffer[] } };
}

/**
 * The stable cookie-signing secret (decision 12 of
 * docs/specs/relying-party-postgres-apps.md): shared by every instance and kept
 * across restarts, so that a session cookie stays valid as long as its durable
 * session. The development command generates it once; production takes it
 * from secret storage.
 */
export function readCookieSecret(env: NodeJS.ProcessEnv): Buffer {
  const raw = value(env, cookieSecretVariable);
  if (raw === undefined) {
    throw new StorageConfigError(
      `Missing ${cookieSecretVariable}. \`npm run dev\` in apps/example (or \`npm run dev:example\` in the CEA repository) ` +
      'generates one into the environment file; in production take it from secret storage (see apps/example/README.md).',
    );
  }
  const secret = decodeKey(raw);
  if (secret === undefined) throw new StorageConfigError(`${cookieSecretVariable} must be 32 bytes, base64-encoded.`);
  return secret;
}
