import { execFile } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { CeaMcpError } from './errors.js';

/** Exit status and output of a git command in the project; status undefined without git or outside a repository. */
function git(directory: string, args: readonly string[]): Promise<{ status: number | undefined; stdout: string }> {
  return new Promise((resolve) => {
    execFile('git', [...args], { cwd: directory, timeout: 10_000 }, (error, stdout) => {
      if (error === null) resolve({ status: 0, stdout });
      else if (typeof error.code === 'number' && error.code !== 128) resolve({ status: error.code, stdout });
      else resolve({ status: undefined, stdout: '' });
    });
  });
}

/**
 * Whether a shared rule of the repository ignores the project-relative file:
 * the rule Git applies comes from a `.gitignore` file and does not negate.
 * Undefined without git or outside a repository.
 */
async function ignoredBySharedRule(directory: string, file: string): Promise<boolean | undefined> {
  // `--verbose` names the rule that decides, including negations. Rules of the
  // clone-local `.git/info/exclude` and the developer's global excludes file
  // do not travel with the repository, so they never count.
  const { status, stdout } = await git(directory, ['-c', `core.excludesFile=${devNull}`, 'check-ignore', '--verbose', '--no-index', '--', file]);
  if (status === undefined) return undefined;
  const decision = /^(.*?):\d+:(.*)\t/.exec(stdout);
  if (status !== 0 || decision === null) return false;
  const [, source = '', pattern = ''] = decision;
  return (source === '.gitignore' || source.endsWith('/.gitignore')) && !pattern.startsWith('!');
}

/** Whether Git tracks the project-relative file, so that ignore rules no longer apply to it. */
export async function isTracked(projectDirectory: string, file: string): Promise<boolean> {
  return (await git(projectDirectory, ['ls-files', '--error-unmatch', '--', file])).status === 0;
}

/**
 * The anchored gitignore entry that matches exactly the project-relative
 * file: the glob characters `*`, `?`, `[`, `]` and the escape character `\`
 * lose their meaning, and a trailing space is kept.
 */
function ignoreEntry(file: string): string {
  return `/${file.replace(/[\\*?[\]]/g, '\\$&').replace(/ $/, '\\ ')}`;
}

/**
 * Makes sure Git ignores the project-relative file in every clone: keeps an
 * existing rule of a `.gitignore` file, otherwise appends the escaped
 * `/<file>` to the project's `.gitignore`, and then checks again that a
 * shared rule ignores the file. A rule that still leaves it unignored, such
 * as a negation in a deeper `.gitignore`, is refused as
 * `environmentFileUnsafe`.
 * Without git or outside a repository, an exact entry in `.gitignore` counts
 * as a rule.
 * Returns the added entry, or null when a rule already existed.
 */
export async function ensureIgnored(projectDirectory: string, file: string): Promise<{ path: string; added: string | null }> {
  const path = join(projectDirectory, '.gitignore');
  const entry = ignoreEntry(file);
  const current = await readFile(path, 'utf8').catch(() => '');
  const ignored = await ignoredBySharedRule(projectDirectory, file);
  const listed = current.split(/\r?\n/).some((line) => line.trim() === entry || line.trim() === entry.slice(1));
  if (ignored === true || (ignored === undefined && listed)) return { path, added: null };
  await appendFile(path, `${current === '' || current.endsWith('\n') ? '' : '\n'}${entry}\n`);
  if (await ignoredBySharedRule(projectDirectory, file) === false) {
    const environmentFile = join(projectDirectory, file);
    throw new CeaMcpError('environmentFileUnsafe',
      `Git still does not ignore the environment file ${environmentFile} after ${entry} was added to ${path}, for example because a deeper .gitignore negates the rule, so the client secret could be committed. ` +
      'No secret was generated and the environment file was not written. Remove the negating rule or choose another environment file, then try again.',
      { environmentFile });
  }
  return { path, added: entry };
}
