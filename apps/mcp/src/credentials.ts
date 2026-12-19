import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { writePrivateFile } from './private-file.js';

/**
 * What the MCP server keeps for one CEA installation after sign-in. Tokens
 * stay in this file and in memory; no tool result contains them.
 */
export type Credential = {
  readonly issuer: string;
  readonly clientId: string;
  readonly apiUrl: string;
  readonly tokenEndpoint: string;
  readonly endSessionEndpoint: string | undefined;
  readonly accessToken: string;
  /** Epoch milliseconds. */
  readonly accessTokenExpiresAt: number;
  readonly refreshToken: string;
  readonly account: { readonly accountId: string; readonly email?: string };
};

type CredentialFile = { readonly version: 1; readonly installations: Readonly<Record<string, Credential>> };

/**
 * The user-level credential file `credentials.json`, keyed by CEA base URL.
 * The directory is created with mode 0700 and the file is always written with
 * mode 0600 through an atomic rename, so concurrent servers never read a
 * partial file.
 */
export function createCredentialStore(configDirectory: string) {
  const path = join(configDirectory, 'credentials.json');
  const lockPath = join(configDirectory, 'credentials.lock');

  /** Takes the lock file; a lock older than 30 seconds belongs to a crashed process and is broken. */
  async function lock(): Promise<() => Promise<void>> {
    await mkdir(configDirectory, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 600; attempt++) {
      try {
        await (await open(lockPath, 'wx', 0o600)).close();
        return () => rm(lockPath, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const held = await stat(lockPath).catch(() => undefined);
        if (held !== undefined && Date.now() - held.mtimeMs > 30_000) await rm(lockPath, { force: true });
        else await sleep(50);
      }
    }
    throw new Error('The credential file stays locked');
  }

  async function readAll(): Promise<Record<string, Credential>> {
    try {
      const file = JSON.parse(await readFile(path, 'utf8')) as Partial<CredentialFile>;
      return file.version === 1 && typeof file.installations === 'object' && file.installations !== null
        ? { ...file.installations } : {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return {};
      throw error;
    }
  }

  async function writeAll(installations: Record<string, Credential>): Promise<void> {
    if (Object.keys(installations).length === 0) {
      await rm(path, { force: true });
      return;
    }
    await mkdir(configDirectory, { recursive: true, mode: 0o700 });
    const file: CredentialFile = { version: 1, installations };
    await writePrivateFile(path, `${JSON.stringify(file, null, 2)}\n`);
  }

  return {
    path,
    async read(ceaBaseUrl: string): Promise<Credential | undefined> {
      return (await readAll())[ceaBaseUrl];
    },
    async save(ceaBaseUrl: string, credential: Credential): Promise<void> {
      await writeAll({ ...(await readAll()), [ceaBaseUrl]: credential });
    },
    /** Runs `action` while no other server process of this user changes credentials through `exclusively`. */
    async exclusively<T>(action: () => Promise<T>): Promise<T> {
      const release = await lock();
      try {
        return await action();
      } finally {
        await release();
      }
    },
    async remove(ceaBaseUrl: string): Promise<void> {
      const { [ceaBaseUrl]: _removed, ...others } = await readAll();
      await writeAll(others);
    },
  };
}

export type CredentialStore = ReturnType<typeof createCredentialStore>;
