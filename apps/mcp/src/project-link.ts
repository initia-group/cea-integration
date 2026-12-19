import { readFile, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { CeaMcpError } from './errors.js';

/** The project file linking a project to its CEA application; never contains a secret. */
export const projectLinkFileName = 'cea-integration.json';

/**
 * `environmentFile` names the project-relative environment file step 2 wrote
 * and `secretVariable` the variable it put the client secret in, so that
 * later tools find the secret to redact.
 */
export type ProjectLink = {
  readonly ceaBaseUrl: string;
  readonly applicationId: string;
  readonly environmentFile?: string;
  readonly secretVariable?: string;
};

/** The project directory: the tool argument when given, otherwise the server's working directory. */
export async function resolveProjectDirectory(argument: string | undefined, fallback: string): Promise<string> {
  const directory = argument ?? fallback;
  if (!isAbsolute(directory) || !(await stat(directory).catch(() => undefined))?.isDirectory()) {
    throw new CeaMcpError('validationFailed', `The project directory ${directory} is not an existing absolute directory.`);
  }
  return directory;
}

export async function readProjectLink(projectDirectory: string): Promise<ProjectLink | undefined> {
  let text: string;
  try {
    text = await readFile(join(projectDirectory, projectLinkFileName), 'utf8');
  } catch {
    return undefined;
  }
  const link = parsedObject(text);
  if (link === undefined) {
    // The parser's message is left out: it quotes the file's content.
    throw new CeaMcpError('projectNotLinked',
      `${projectLinkFileName} in ${projectDirectory} is not a valid project link: it must be a JSON object with ceaBaseUrl and applicationId. ` +
      'Fix the file, or delete it and pass the application ID.');
  }
  if (typeof link.ceaBaseUrl !== 'string' || typeof link.applicationId !== 'string') {
    throw new CeaMcpError('projectNotLinked', `${projectLinkFileName} is incomplete: it needs ceaBaseUrl and applicationId.`);
  }
  return {
    ceaBaseUrl: link.ceaBaseUrl,
    applicationId: link.applicationId,
    ...(typeof link.environmentFile === 'string' ? { environmentFile: link.environmentFile } : {}),
    ...(typeof link.secretVariable === 'string' ? { secretVariable: link.secretVariable } : {}),
  };
}

function parsedObject(text: string): Partial<Record<keyof ProjectLink, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export async function writeProjectLink(projectDirectory: string, link: ProjectLink): Promise<string> {
  const path = join(projectDirectory, projectLinkFileName);
  const content = {
    ceaBaseUrl: link.ceaBaseUrl,
    applicationId: link.applicationId,
    ...(link.environmentFile === undefined ? {} : { environmentFile: link.environmentFile }),
    ...(link.secretVariable === undefined ? {} : { secretVariable: link.secretVariable }),
  };
  await writeFile(path, `${JSON.stringify(content, null, 2)}\n`);
  return path;
}
