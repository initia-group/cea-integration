import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

// Black-box harness of the CEA MCP server tests: the built server (dist/) over
// stdio and an MCP client in the test. The MCP server reaches CEA only through
// its public HTTP contracts, like any external consumer. Tests that need the
// CEA API add ./cea-api.js, which this file never imports: the public release
// mirror ships this harness without the CEA API part (#322).

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
/** The default test browser: follows redirects; the test issuer consents automatically. */
const redirectBrowser = fileURLToPath(new URL('./test-browser.mjs', import.meta.url));

export function baseEnvironment(): Record<string, string> {
  return Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'SYSTEMROOT'].flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, value]];
  }));
}

/** A scratch directory removed by {@link removeDirectories}. */
const directories: string[] = [];
export function scratchDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), `cea-mcp-${prefix}-`));
  directories.push(directory);
  return directory;
}
export function removeDirectories(): void {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
}

/**
 * A browser for the sign-in seam CEA_MCP_BROWSER: an executable that follows
 * the authorization request's redirects to the loopback callback, as a
 * browser does after the person signed in.
 */
function testBrowser(script: string, delayMs: number): string {
  const path = join(scratchDirectory('browser'), 'browser');
  const delay = delayMs > 0 ? `sleep ${(delayMs / 1000).toFixed(3)}\n` : '';
  writeFileSync(path, `#!/bin/sh\n${delay}exec "${process.execPath}" "${script}" "$1"\n`);
  chmodSync(path, 0o755);
  return path;
}

export type McpSession = {
  readonly client: Client;
  /** The server's user-level configuration directory (credential file). */
  readonly configDirectory: string;
  /** The server's working directory, the default project directory. */
  readonly projectDirectory: string;
  /** Calls a tool; returns its structured content and the text the assistant reads. */
  call(name: string, args?: Record<string, unknown>, options?: CallOptions): Promise<ToolOutcome>;
  /** Everything the server wrote to stderr (its log) so far. */
  stderr(): string;
  close(): Promise<void>;
};

export type CallOptions = {
  readonly timeoutMs?: number;
  /** Requests progress notifications (the client then sends a progress token) and receives each. */
  readonly onProgress?: () => void;
  /** Lets every progress notification restart the request timeout. */
  readonly resetTimeoutOnProgress?: boolean;
};

export type ToolOutcome = {
  readonly isError: boolean;
  readonly structured: Record<string, unknown>;
  /** Everything the assistant sees, for checks that no secret leaks. */
  readonly raw: string;
};

/** Starts the built CEA MCP server and waits for it to stop, as for a startup error; returns its exit code and log. */
export function runMcpServerUntilExit(options: {
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}): { readonly status: number | null; readonly stderr: string } {
  const result = spawnSync(process.execPath, [join(packageRoot, 'dist', 'main.js'), ...(options.args ?? [])], {
    cwd: scratchDirectory('project'),
    env: { ...baseEnvironment(), CEA_MCP_CONFIG_DIR: scratchDirectory('config'), ...options.env },
    input: '',
    encoding: 'utf8',
    timeout: 10_000,
  });
  return { status: result.status, stderr: result.stderr };
}

/** Starts the built CEA MCP server over stdio and connects an MCP client as Claude Code does (2025-era handshake). */
export async function startMcpServer(options: {
  readonly baseUrl?: string;
  readonly configDirectory?: string;
  readonly projectDirectory?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** The test browser script (default: follow redirects); see ./cea-api.js for Keycloak's login form. */
  readonly browserScript?: string;
  /** The test browser waits this long before it completes the sign-in, as a person does. */
  readonly browserDelayMs?: number;
} = {}): Promise<McpSession> {
  const configDirectory = options.configDirectory ?? scratchDirectory('config');
  const projectDirectory = options.projectDirectory ?? scratchDirectory('project');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(packageRoot, 'dist', 'main.js'), ...(options.args ?? [])],
    cwd: projectDirectory,
    env: {
      ...baseEnvironment(),
      CEA_MCP_CONFIG_DIR: configDirectory,
      CEA_MCP_BROWSER: testBrowser(options.browserScript ?? redirectBrowser, options.browserDelayMs ?? 0),
      ...(options.baseUrl === undefined ? {} : { CEA_BASE_URL: options.baseUrl }),
      ...options.env,
    },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const client = new Client({ name: 'cea-mcp-test', version: '0.0.0' });
  await client.connect(transport, { prior: { kind: 'legacy' } });
  return {
    client,
    configDirectory,
    projectDirectory,
    stderr: () => stderr,
    async call(name, args = {}, callOptions = {}) {
      const result = await client.callTool({ name, arguments: args }, {
        ...(callOptions.timeoutMs === undefined ? {} : { timeout: callOptions.timeoutMs }),
        ...(callOptions.onProgress === undefined ? {} : { onprogress: callOptions.onProgress }),
        ...(callOptions.resetTimeoutOnProgress === undefined ? {} : { resetTimeoutOnProgress: callOptions.resetTimeoutOnProgress }),
      });
      return {
        isError: result.isError === true,
        structured: (result.structuredContent ?? {}) as Record<string, unknown>,
        raw: JSON.stringify(result),
      };
    },
    close: () => client.close(),
  };
}
