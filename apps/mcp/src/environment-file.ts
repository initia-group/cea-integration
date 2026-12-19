import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { CeaMcpError } from './errors.js';
import { writePrivateFile } from './private-file.js';

/**
 * The project's environment file (decided 2026-12-16): `.env` in the project
 * root unless the project uses another file, which the tools accept as a
 * path relative to the project root.
 */
export const defaultEnvironmentFile = '.env';

/** The project-relative environment file, in POSIX form; never outside the project. */
export function environmentFilePath(argument: string | undefined): string {
  const relative = normalize(argument ?? defaultEnvironmentFile).split(sep).join('/');
  if (relative === '' || relative === '.' || isAbsolute(relative) || relative === '..' || relative.startsWith('../')) {
    throw new CeaMcpError('validationFailed',
      `The environment file ${argument ?? defaultEnvironmentFile} lies outside the project; it must be a path inside the project, for example ${defaultEnvironmentFile}. Nothing was written.`);
  }
  return relative;
}

/**
 * Refuses an environment file that is a symbolic link, as ticket #284 requires:
 * writing replaces a link by a regular file, and the ignore rule would not
 * cover the file the link leads to. As an implementation choice, not part of
 * that requirement, a symbolic link to a directory on the way is refused too,
 * even when it stays inside the project, because it could place the file
 * elsewhere. Checks the parts of the path that exist; nothing is written.
 */
export async function requireEnvironmentFileInProject(projectDirectory: string, file: string): Promise<void> {
  let path = projectDirectory;
  for (const part of file.split('/')) {
    path = join(path, part);
    const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (entry === undefined) return;
    if (entry.isSymbolicLink()) {
      throw new CeaMcpError('environmentFileUnsafe',
        `The environment file ${join(projectDirectory, file)} ${path === join(projectDirectory, file) ? 'is' : `lies behind ${path}, which is`} a symbolic link, so the client secret could end up outside the project or in a file Git does not ignore. ` +
        'Nothing was written. Replace the link by a regular file or directory in the project, or choose another environment file.',
        { environmentFile: join(projectDirectory, file) });
    }
  }
}

const assignment = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

function unquote(raw: string): string {
  const value = raw.trim();
  const quoted = /^(["'`])(.*)\1$/.exec(value);
  if (quoted !== null) return quoted[2] ?? '';
  return value.replace(/\s+#.*$/, '');
}

export async function readEnvironmentFile(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

/** The non-empty values of every assignment of the variable in the file's text. */
export function variableValues(text: string | undefined, name: string): string[] {
  return (text ?? '').split(/\r?\n/).flatMap((line) => {
    const match = assignment.exec(line);
    const value = match?.[1] === name ? unquote(match[2] ?? '') : '';
    return value === '' ? [] : [value];
  });
}

/**
 * Whether any assignment of the variable in the file's text has a non-empty
 * value: an empty assignment before the real one never hides an existing
 * secret.
 */
export function hasValue(text: string | undefined, name: string): boolean {
  return variableValues(text, name).length > 0;
}

function serialize(value: string): string {
  return /^[\w.\-~:/@+=]*$/.test(value) ? value : JSON.stringify(value);
}

/**
 * Sets the variables, replacing their first assignment and dropping repeated
 * ones, keeping every other line. The file is replaced atomically and
 * readable only by the developer (mode 0600).
 */
export async function writeVariables(path: string, current: string | undefined, values: Readonly<Record<string, string>>): Promise<void> {
  const pending = new Map(Object.entries(values));
  const written = new Set<string>();
  const lines: string[] = [];
  const existing = current === undefined || current === '' ? [] : current.replace(/\r?\n$/, '').split(/\r?\n/);
  for (const line of existing) {
    const name = assignment.exec(line)?.[1];
    if (name !== undefined && pending.has(name)) {
      if (!written.has(name)) lines.push(`${name}=${serialize(pending.get(name) ?? '')}`);
      written.add(name);
      continue;
    }
    lines.push(line);
  }
  for (const [name, value] of pending) {
    if (!written.has(name)) lines.push(`${name}=${serialize(value)}`);
  }
  await writePrivateFile(path, `${lines.join('\n')}\n`);
}
