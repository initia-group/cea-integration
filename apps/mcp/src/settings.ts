import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { defaultProgressInterval } from './progress.js';
import { parseUrl } from './url.js';

/** The production pilot; every CEA installation serves the same public contracts. */
export const defaultCeaBaseUrl = 'https://cea.initia.group';

export type Settings = {
  /** Origin of the CEA management UI, for example https://cea.initia.group. */
  readonly ceaBaseUrl: string;
  /** User-level directory of the credential file, outside every project. */
  readonly configDirectory: string;
  /** Default project directory: the directory the MCP client started the server in. */
  readonly projectDirectory: string;
  /** Executable that opens the authorization URL instead of the system browser. */
  readonly browser: string | undefined;
  /** Interval of the progress notifications of sign_in and run_conformance_test in milliseconds. */
  readonly progressIntervalMs: number;
};

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A CEA base URL is an origin: `https`, or `http` on a loopback host for a
 * locally running CEA.
 */
export function parseCeaBaseUrl(value: string): string {
  const url = parseUrl(value.trim());
  if (url === null || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' ||
      (url.pathname !== '/' && url.pathname !== '') ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackHosts.has(url.hostname)))) {
    throw new Error(`Invalid CEA base URL "${value}": use an https origin, or http on localhost for a local CEA`);
  }
  return url.origin;
}

/**
 * The value of an option given as `name value` or `name=value`. An option
 * without a value is an error with the caller's message, never a fallback to
 * another setting.
 */
function argument(args: readonly string[], name: string, missingValue: string): string | undefined {
  const index = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (index === -1) return undefined;
  const arg = args[index] ?? '';
  const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[index + 1];
  if (value === undefined || value.trim() === '' || value.startsWith('-')) {
    throw new Error(missingValue);
  }
  return value;
}

function configured(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/**
 * The progress interval: CEA_MCP_PROGRESS_INTERVAL_MS, which tests lower, only
 * below the default, so that no configuration sends progress less often.
 */
function progressInterval(value: string | undefined): number {
  const interval = value === undefined ? Number.NaN : Number(value);
  return Number.isInteger(interval) && interval > 0 && interval < defaultProgressInterval ? interval : defaultProgressInterval;
}

/**
 * The user-level configuration directory of the credential file, never
 * relative to the working directory, which is the project: a relative
 * XDG_CONFIG_HOME or APPDATA is ignored, as the XDG Base Directory
 * specification requires; a relative CEA_MCP_CONFIG_DIR stops the server.
 */
function configDirectory(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const absolute = platform === 'win32' ? win32.isAbsolute : posix.isAbsolute;
  const explicit = configured(env, 'CEA_MCP_CONFIG_DIR');
  if (explicit !== undefined) {
    if (!absolute(explicit)) {
      throw new Error(`CEA_MCP_CONFIG_DIR must be an absolute path, not "${explicit}": a relative directory would place the credential file with your CEA tokens inside the project`);
    }
    return explicit;
  }
  const absoluteSetting = (name: string) => {
    const value = configured(env, name);
    return value !== undefined && absolute(value) ? value : undefined;
  };
  const userConfig = absoluteSetting('XDG_CONFIG_HOME') ??
    (platform === 'win32' ? absoluteSetting('APPDATA') ?? join(homedir(), 'AppData', 'Roaming') : join(homedir(), '.config'));
  return join(userConfig, 'cea-mcp');
}

/**
 * Reads the settings: `--base-url` before CEA_BASE_URL before the production
 * pilot; CEA_MCP_CONFIG_DIR before `$XDG_CONFIG_HOME/cea-mcp` before the
 * platform's user configuration directory (absolute paths only); CEA_MCP_BROWSER;
 * CEA_MCP_PROGRESS_INTERVAL_MS.
 */
export function readSettings(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform): Settings {
  const baseUrlArgument = argument(args, '--base-url',
    '--base-url needs a CEA base URL, for example --base-url http://localhost:5173');
  const ceaBaseUrl = parseCeaBaseUrl(baseUrlArgument ?? configured(env, 'CEA_BASE_URL') ?? defaultCeaBaseUrl);
  return {
    ceaBaseUrl,
    configDirectory: configDirectory(env, platform),
    projectDirectory: cwd,
    browser: configured(env, 'CEA_MCP_BROWSER'),
    progressIntervalMs: progressInterval(configured(env, 'CEA_MCP_PROGRESS_INTERVAL_MS')),
  };
}
