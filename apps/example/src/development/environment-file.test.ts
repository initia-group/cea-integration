import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureGeneratedSecret } from './environment-file.js';

const generated = Buffer.alloc(32, 7);
const generatedKey = generated.toString('base64');
const random = (size: number): Buffer => generated.subarray(0, size);

describe('development secrets generated into the environment file', () => {
  let directory: string;
  let file: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'cea-example-env-'));
    file = join(directory, '.env');
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('writes a random key once into a missing environment file and reports it', async () => {
    const result = await ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY', env: {}, file, random });
    expect(result).toEqual({ key: generatedKey, generated: true });
    expect(await readFile(file, 'utf8')).toBe(`CEA_EXAMPLE_SESSION_ENCRYPTION_KEY=${generatedKey}\n`);
  });

  it('appends the key to an existing environment file and keeps its content', async () => {
    await writeFile(file, 'CEA_EXAMPLE_CLIENT_ID=app-demo');
    await ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY', env: { CEA_EXAMPLE_CLIENT_ID: 'app-demo' }, file, random });
    expect(await readFile(file, 'utf8'))
      .toBe(`CEA_EXAMPLE_CLIENT_ID=app-demo\nCEA_EXAMPLE_SESSION_ENCRYPTION_KEY=${generatedKey}\n`);
  });

  it('keeps a key that is already set and writes nothing', async () => {
    await writeFile(file, 'CEA_EXAMPLE_CLIENT_ID=app-demo\n');
    const result = await ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY', env: { CEA_EXAMPLE_SESSION_ENCRYPTION_KEY: 'existing' }, file, random });
    expect(result).toEqual({ key: 'existing', generated: false });
    expect(await readFile(file, 'utf8')).toBe('CEA_EXAMPLE_CLIENT_ID=app-demo\n');
  });

  it('writes each variable once, one after the other', async () => {
    await ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY', env: {}, file, random });
    await ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_COOKIE_SECRET', env: {}, file, random });
    expect(await readFile(file, 'utf8'))
      .toBe(`CEA_EXAMPLE_SESSION_ENCRYPTION_KEY=${generatedKey}\nCEA_EXAMPLE_COOKIE_SECRET=${generatedKey}\n`);
  });

  it('refuses to add a second key when the file sets the variable without a value', async () => {
    await writeFile(file, 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY=\n');
    await expect(ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY', env: {}, file, random })).rejects.toThrow(/already sets CEA_EXAMPLE_SESSION_ENCRYPTION_KEY without a value/);
    expect(await readFile(file, 'utf8')).toBe('CEA_EXAMPLE_SESSION_ENCRYPTION_KEY=\n');
  });

  it('takes the value from the file when the environment does not hold it, for example after a concurrent start', async () => {
    await writeFile(file, 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY="from-file"\n');
    const result = await ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY', env: {}, file, random });
    expect(result).toEqual({ key: 'from-file', generated: false });
    expect(await readFile(file, 'utf8')).toBe('CEA_EXAMPLE_SESSION_ENCRYPTION_KEY="from-file"\n');
  });

  it('names an empty environment variable that hides the value in the file', async () => {
    await writeFile(file, 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY=from-file\n');
    await expect(ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY', env: { CEA_EXAMPLE_SESSION_ENCRYPTION_KEY: ' ' }, file, random }))
      .rejects.toThrow(/environment sets CEA_EXAMPLE_SESSION_ENCRYPTION_KEY to an empty value/);
  });

  it('keeps every key when several development commands generate at the same time', async () => {
    await writeFile(file, 'CEA_EXAMPLE_CLIENT_ID=app-demo\n');
    let count = 0;
    const distinct = (size: number): Buffer => Buffer.alloc(size, ++count);
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY', env: {}, file, random: distinct })),
      ...Array.from({ length: 4 }, () => ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_COOKIE_SECRET', env: {}, file, random: distinct })),
    ]);
    const content = await readFile(file, 'utf8');
    const lines = content.trimEnd().split('\n');
    expect(lines[0]).toBe('CEA_EXAMPLE_CLIENT_ID=app-demo');
    expect(lines.filter((line) => line.startsWith('CEA_EXAMPLE_SESSION_ENCRYPTION_KEY='))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('CEA_EXAMPLE_COOKIE_SECRET='))).toHaveLength(1);
    expect(new Set(results.slice(0, 4).map((result) => result.key)).size).toBe(1);
    expect(new Set(results.slice(4).map((result) => result.key)).size).toBe(1);
    expect(results.filter((result) => result.generated)).toHaveLength(2);
    expect(await readdir(directory)).toEqual(['.env']);
  });

  it.skipIf(process.platform === 'win32')('leaves the environment file readable only by its owner, also when it existed before', async () => {
    await writeFile(file, 'CEA_EXAMPLE_CLIENT_ID=app-demo\n');
    await chmod(file, 0o644);
    await ensureGeneratedSecret({ variable: 'CEA_EXAMPLE_SESSION_ENCRYPTION_KEY', env: {}, file, random });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});
