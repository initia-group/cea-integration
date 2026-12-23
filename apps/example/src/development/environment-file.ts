import { randomBytes } from 'node:crypto';
import { open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { generateSecret } from '../server/storage.js';

/** How long a development command waits for another one that writes the environment file. */
const lockWaitMs = 10_000;

async function readIfExists(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw failure;
  }
}

/**
 * Runs `action` while holding an exclusive lock file next to the environment
 * file, so that two development commands starting at once never write it at
 * the same time and lose a key.
 */
async function withFileLock<T>(file: string, action: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    try {
      await (await open(lock, 'wx', 0o600)).close();
      break;
    } catch (failure) {
      if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure;
      if (Date.now() >= deadline) {
        throw new Error(`${lock} exists: another development command is writing ${file}. ` +
          'If none runs, remove the lock file and start again.');
      }
      await delay(25);
    }
  }
  try {
    return await action();
  } finally {
    await rm(lock, { force: true });
  }
}

/** The value of the last line that sets `variable`, unquoted; undefined when no line sets it. */
function valueIn(content: string, variable: string): string | undefined {
  const lines = [...content.matchAll(new RegExp(`^\\s*(?:export\\s+)?${variable}\\s*=(.*)$`, 'gm'))];
  const raw = lines.at(-1)?.[1]?.trim();
  if (raw === undefined) return undefined;
  const quoted = /^(["'])(.*)\1$/.exec(raw);
  return quoted ? quoted[2]!.trim() : raw;
}

/**
 * A secret of the development command (the encryption key, the cookie-signing
 * secret): the one already set, or a random value written once into the
 * environment file, so that stored sessions and their cookies stay valid across
 * restarts. Production takes both from secret storage. The file is re-read
 * under a lock and replaced atomically, readable only by its owner.
 */
export async function ensureGeneratedSecret(options: {
  readonly variable: string;
  readonly env: NodeJS.ProcessEnv;
  readonly file: string;
  readonly random: (size: number) => Buffer;
}): Promise<{ readonly key: string; readonly generated: boolean }> {
  const { variable } = options;
  const existing = options.env[variable]?.trim();
  if (existing) return { key: existing, generated: false };
  // Through a link, the file it points to is replaced.
  const file = await realpath(options.file).catch((failure: NodeJS.ErrnoException) => {
    if (failure.code === 'ENOENT') return options.file;
    throw failure;
  });
  return withFileLock(file, async () => {
    const content = await readIfExists(file);
    const stored = valueIn(content, variable);
    if (stored === '') {
      // A second entry would leave the file ambiguous.
      throw new Error(`${file} already sets ${variable} without a value; ` +
        'remove that line to generate a value, or set one of 32 bytes, base64-encoded.');
    }
    if (stored !== undefined) {
      if (options.env[variable] !== undefined) {
        throw new Error(`The environment sets ${variable} to an empty value, which hides the value in ${file}; ` +
          'unset it in the shell.');
      }
      // Written by another development command since this one loaded the file.
      return { key: stored, generated: false };
    }
    const key = generateSecret(options.random);
    const separator = content === '' || content.endsWith('\n') ? '' : '\n';
    const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, `${content}${separator}${variable}=${key}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
    } catch (failure) {
      await rm(temporary, { force: true });
      throw failure;
    }
    return { key, generated: true };
  });
}
