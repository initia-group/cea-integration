import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Keys that encrypt tokens at rest (AES-256-GCM, 32 bytes each). `current`
 * encrypts everything written; `previous` keys only decrypt, so that a key can
 * be rotated with an overlap: add the old key as previous, make the new key
 * current, and drop the old key once every entry written with it has been
 * rewritten or has expired.
 */
export interface PostgresStorageEncryptionKeys {
  readonly current: Uint8Array;
  readonly previous?: readonly Uint8Array[];
}

const keyLength = 32;
const ivLength = 12;
const tagLength = 16;
/** First byte of every ciphertext: the format, so that it can change later. */
const formatVersion = 1;

export interface Encryption {
  /** Encrypts `value` bound to `context`, for example the table and row ID. */
  encrypt(value: unknown, context: string): Buffer;
  decrypt(ciphertext: Uint8Array, context: string): unknown;
}

export function createEncryption(keys: PostgresStorageEncryptionKeys): Encryption {
  const all = [keys.current, ...(keys.previous ?? [])];
  if (all.some((key) => key.length !== keyLength)) {
    throw new Error(`Every encryption key of the PostgreSQL storage must be ${keyLength} bytes.`);
  }
  const current = Buffer.from(keys.current);
  const decryptionKeys = all.map((key) => Buffer.from(key));

  return {
    encrypt(value, context) {
      const iv = randomBytes(ivLength);
      const cipher = createCipheriv('aes-256-gcm', current, iv);
      cipher.setAAD(Buffer.from(context));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([Buffer.of(formatVersion), iv, cipher.getAuthTag(), ciphertext]);
    },
    decrypt(stored, context) {
      const data = Buffer.from(stored);
      if (data[0] !== formatVersion || data.length < 1 + ivLength + tagLength) {
        throw new Error('Unknown ciphertext format in the PostgreSQL storage.');
      }
      const iv = data.subarray(1, 1 + ivLength);
      const tag = data.subarray(1 + ivLength, 1 + ivLength + tagLength);
      const ciphertext = data.subarray(1 + ivLength + tagLength);
      for (const key of decryptionKeys) {
        try {
          const decipher = createDecipheriv('aes-256-gcm', key, iv);
          decipher.setAAD(Buffer.from(context));
          decipher.setAuthTag(tag);
          return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
        } catch {
          // Not this key; try the next one.
        }
      }
      throw new Error('None of the configured keys decrypts an entry of the PostgreSQL storage; pass the key it was written with as a previous key.');
    },
  };
}
