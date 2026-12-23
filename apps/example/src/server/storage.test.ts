import { describe, expect, it } from 'vitest';
import { readCookieSecret, readStorageConfig } from './storage.js';

// Known-good keys: 32 bytes each, base64.
const current = Buffer.alloc(32, 1);
const previous = Buffer.alloc(32, 2);
const older = Buffer.alloc(32, 3);
const key = { CEA_EXAMPLE_SESSION_ENCRYPTION_KEY: current.toString('base64') };

describe('reference application storage configuration', () => {
  it('defaults to the Compose database of the reference application', () => {
    expect(readStorageConfig(key)).toEqual({
      databaseUrl: 'postgresql://cea_example:cea_example@127.0.0.1:54331/cea_example',
      encryptionKeys: { current, previous: [] },
    });
  });

  it('follows CEA_EXAMPLE_POSTGRES_PORT for the default database', () => {
    expect(readStorageConfig({ ...key, CEA_EXAMPLE_POSTGRES_PORT: '55001' }).databaseUrl)
      .toBe('postgresql://cea_example:cea_example@127.0.0.1:55001/cea_example');
  });

  it('takes the database URL and previous keys of a rotation from the environment', () => {
    expect(readStorageConfig({
      ...key,
      CEA_EXAMPLE_DATABASE_URL: 'postgresql://app@db.example.test/app',
      CEA_EXAMPLE_SESSION_ENCRYPTION_KEY_PREVIOUS: `${previous.toString('base64')}, ${older.toString('base64')}`,
    })).toEqual({
      databaseUrl: 'postgresql://app@db.example.test/app',
      encryptionKeys: { current, previous: [previous, older] },
    });
  });

  it('requires the encryption key and names the command that generates one', () => {
    expect(() => readStorageConfig({})).toThrow(/Missing CEA_EXAMPLE_SESSION_ENCRYPTION_KEY.*npm run dev/);
  });

  it.each([
    ['too short', Buffer.alloc(16, 1).toString('base64')],
    ['not base64', 'not a key'],
  ])('rejects an encryption key that is %s', (_, value) => {
    expect(() => readStorageConfig({ CEA_EXAMPLE_SESSION_ENCRYPTION_KEY: value }))
      .toThrow('CEA_EXAMPLE_SESSION_ENCRYPTION_KEY must be 32 bytes, base64-encoded.');
    expect(() => readStorageConfig({ ...key, CEA_EXAMPLE_SESSION_ENCRYPTION_KEY_PREVIOUS: value }))
      .toThrow('CEA_EXAMPLE_SESSION_ENCRYPTION_KEY_PREVIOUS must list keys of 32 bytes, base64-encoded, separated by commas.');
  });

  it('rejects a port outside 1 to 65535', () => {
    expect(() => readStorageConfig({ ...key, CEA_EXAMPLE_POSTGRES_PORT: '70000' }))
      .toThrow('CEA_EXAMPLE_POSTGRES_PORT must be an integer from 1 to 65535.');
  });
});

describe('reference application cookie-signing secret', () => {
  it('reads a stable secret of 32 bytes, base64', () => {
    expect(readCookieSecret({ CEA_EXAMPLE_COOKIE_SECRET: current.toString('base64') })).toEqual(current);
  });

  it('requires the secret and names the command that generates one', () => {
    expect(() => readCookieSecret({})).toThrow(/Missing CEA_EXAMPLE_COOKIE_SECRET.*npm run dev/);
  });

  it('rejects a secret that is not 32 bytes, base64', () => {
    expect(() => readCookieSecret({ CEA_EXAMPLE_COOKIE_SECRET: 'short' }))
      .toThrow('CEA_EXAMPLE_COOKIE_SECRET must be 32 bytes, base64-encoded.');
  });
});
