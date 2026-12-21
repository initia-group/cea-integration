import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ClientType } from './contract.js';
import { fixtureConfig, fixtureDirectory } from './testing/fixture-defects.js';
import { fixturePort } from './testing/fixture-port.js';

// The published command line, built to dist/ as npx runs it, in a project
// directory holding a cea-conformance.json.

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const cli = join(packageRoot, 'dist', 'cli.js');
const tsx = import.meta.resolve('tsx');
const fixture = join(fixtureDirectory, 'fixture-relying-party.ts');
let project: string;

beforeAll(() => {
  const build = spawnSync(process.execPath, [join(packageRoot, 'build.mjs')], { encoding: 'utf8' });
  expect(build.status, build.stderr + build.stdout).toBe(0);
  project = mkdtempSync(join(tmpdir(), 'cea-conformance-cli-'));
});

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

async function writeProject(defect?: string, clientType: ClientType = 'confidential', beforeStart = ''): Promise<void> {
  const port = await fixturePort();
  const { environment: _environment, ...config } = fixtureConfig(port, clientType);
  writeFileSync(join(project, 'cea-conformance.json'), JSON.stringify({
    ...config,
    startCommand: `${beforeStart}PORT=${port} ${defect === undefined ? '' : `CEA_FIXTURE_DEFECT=${defect} `}` +
      `"${process.execPath}" --import "${tsx}" "${fixture}"`,
  }));
}

/** The lines of a usage text or README block that list the options, normalized. */
const optionLines = (text: string): string[] =>
  text.split('\n').filter((line) => /^\s+-/.test(line)).map((line) => line.trim().replace(/\s+/g, ' '));

const exitStatusSentence = 'Exit status: 0 when every applicable check passed, 1 when a check failed or was skipped ' +
  'or the application did not start, 2 on a usage or configuration error';
const normalized = (text: string): string => text.replaceAll('`', '').replace(/\s+/g, ' ');

interface CliResult { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

function startCea(...args: string[]): { child: ChildProcess; result: Promise<CliResult> } {
  const child = spawn(process.execPath, [cli, ...args], { cwd: project });
  const result = new Promise<CliResult>((accept) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.once('exit', (status, signal) => accept({ status, signal, stdout, stderr }));
  });
  return { child, result };
}

const cea = (...args: string[]): Promise<CliResult> => startCea(...args).result;

/** The status of an HTTP answer at the URL, or undefined when nothing listens. */
async function answer(url: string): Promise<number | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
    await response.arrayBuffer();
    return response.status;
  } catch {
    return undefined;
  }
}

/** An application that listens on the port but never becomes ready; it records its process ID. */
const notReadyApplication = `
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
writeFileSync('application.pid', String(process.pid));
createServer((request, response) => { response.statusCode = 503; response.end(); }).listen(Number(process.env.PORT), 'localhost');
`;

const strayApplications: number[] = [];

afterEach(() => {
  for (const pid of strayApplications.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already stopped.
    }
  }
});

describe('cea-conformance', () => {
  it('exits 0 for a conforming application and writes the JSON report', async () => {
    await writeProject();

    const result = await cea('--report', 'report.json');

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('integration contract 0.1.0');
    expect(result.stdout).toContain('PASSED: 40 passed, 0 failed, 0 skipped.');
    const report = JSON.parse(readFileSync(join(project, 'report.json'), 'utf8'));
    expect(report).toMatchObject({ contractVersion: '0.1.0', verdict: 'passed' });
  });

  it('exits 1 and names the violated obligation, the observation and a hint', async () => {
    await writeProject('unchecked-audience');

    const result = await cea('--json');

    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.verdict).toBe('failed');
    expect(report.checks.filter((check: { verdict: string }) => check.verdict === 'failed')
      .map((check: { id: string; obligation: string }) => [check.id, check.obligation]))
      .toEqual([['token-audience', 'CEA-TOKEN-03']]);
    expect(result.stderr).toMatch(/FAILED +CEA-TOKEN-03 +An access token for another audience is rejected/);
    expect(result.stderr).toMatch(/Hint: Require the access token's aud to contain your client ID\./);
    expect(result.stderr).toContain('FAILED: 39 passed, 1 failed, 0 skipped.');
  });

  it('exits 0 for a conforming public client, reporting back-channel logout as not applicable', async () => {
    await writeProject(undefined, 'public');

    const result = await cea();

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toMatch(/N\/A +CEA-LOGOUT-03 +A logout token without sid ends the sessions of its sub/);
    expect(result.stdout).toContain('PASSED: 27 passed, 0 failed, 0 skipped, 13 not applicable.');
  });

  it('states its package version and the contract version it implements', async () => {
    const { version } = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));

    const result = await cea('--version');

    expect(result.stdout.trim()).toBe(`${version} (integration contract 0.1.0)`);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('stops the application before it exits on %s while the application is not yet ready', async (signal, status) => {
    const port = await fixturePort();
    const { environment: _environment, ...config } = fixtureConfig(port);
    rmSync(join(project, 'application.pid'), { force: true });
    writeFileSync(join(project, 'not-ready.mjs'), notReadyApplication);
    writeFileSync(join(project, 'cea-conformance.json'), JSON.stringify({
      ...config, startCommand: `PORT=${port} "${process.execPath}" not-ready.mjs`,
    }));
    const url = `http://localhost:${port}/ready`;

    const { child, result } = startCea();
    const deadline = Date.now() + 20_000;
    while (await answer(url) !== 503) {
      expect(Date.now(), 'the application never started').toBeLessThan(deadline);
      await delay(100);
    }
    strayApplications.push(Number(readFileSync(join(project, 'application.pid'), 'utf8')));
    child.kill(signal);
    const exited = await result;

    expect({ status: exited.status, signal: exited.signal }).toEqual({ status, signal: null });
    expect(await answer(url), 'the application still listens on its port').toBeUndefined();
    expect(existsSync(join(project, 'application.pid'))).toBe(true);
  }, 40_000);

  it('exits 1 and checks nothing when another process already answers at the readiness URL', async () => {
    const port = await fixturePort();
    const { environment: _environment, ...config } = fixtureConfig(port);
    writeFileSync(join(project, 'cea-conformance.json'), JSON.stringify({ ...config, startCommand: 'sleep 30' }));
    const foreign = createServer((_request, response) => { response.end('ok'); });
    await new Promise<void>((accept) => foreign.listen(port, 'localhost', accept));
    try {
      const result = await cea('--json');

      expect(result.status).toBe(1);
      const report = JSON.parse(result.stdout);
      expect(report.checks).toEqual([]);
      expect(report.error.message).toContain(`http://localhost:${port}/ready`);
    } finally {
      foreign.close();
    }
  }, 40_000);

  it('exits 2 on an invalid configuration', async () => {
    writeFileSync(join(project, 'invalid.json'), JSON.stringify({ clientType: 'hybrid' }));

    const result = await cea('--config', 'invalid.json');

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Configuration error: clientType must be "confidential" or "public".');
  });

  it('exits 2 before the application starts when the report directory is missing', async () => {
    await writeProject(undefined, 'confidential', 'touch started && ');
    rmSync(join(project, 'started'), { force: true });

    const result = await cea('--report', 'missing/report.json');

    expect(result.status, result.stdout + result.stderr).toBe(2);
    expect(result.stderr).toContain(`Usage error: cannot write the report to ${join(realpathSync(project), 'missing', 'report.json')}`);
    expect(existsSync(join(project, 'started')), 'the application started').toBe(false);
  });

  it('exits 2 before the application starts when the report directory is not writable', async () => {
    await writeProject(undefined, 'confidential', 'touch started && ');
    rmSync(join(project, 'started'), { force: true });
    const directory = join(project, 'read-only');
    mkdirSync(directory, { recursive: true });
    chmodSync(directory, 0o500);
    try {
      const result = await cea('--report', 'read-only/report.json');

      expect(result.status, result.stdout + result.stderr).toBe(2);
      expect(result.stderr).toContain(`Usage error: cannot write the report to ${join(realpathSync(directory), 'report.json')}`);
      expect(existsSync(join(project, 'started')), 'the application started').toBe(false);
    } finally {
      chmodSync(directory, 0o700);
    }
  });

  it('prints the summary and the verdict and reports the failure on stderr when the report cannot be written after the run', async () => {
    const directory = join(project, 'reports');
    mkdirSync(directory, { recursive: true });
    chmodSync(directory, 0o700);
    // The application takes the write permission away once the run has started.
    await writeProject(undefined, 'confidential', 'chmod 500 reports && ');
    try {
      const result = await cea('--report', 'reports/report.json');

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain('PASSED: 40 passed, 0 failed, 0 skipped.');
      expect(result.stderr).toContain(`Cannot write the report to ${join(realpathSync(directory), 'report.json')}`);
    } finally {
      chmodSync(directory, 0o700);
    }
  });

  it.each([
    [{ signInLifeTimeSeconds: 10 }, 'Configuration error: signInLifeTimeSeconds is not a configuration key.'],
    [{ environment: { issuer: 'APP', clientId: 'APP' } },
      'Configuration error: environment.issuer and environment.clientId name the same variable APP.'],
  ])('exits 2 on the configuration mistake %j before the application starts', async (mistake, message) => {
    await writeProject(undefined, 'confidential', 'touch started && ');
    rmSync(join(project, 'started'), { force: true });
    const config = JSON.parse(readFileSync(join(project, 'cea-conformance.json'), 'utf8'));
    writeFileSync(join(project, 'mistake.json'), JSON.stringify({ ...config, ...mistake }));

    const result = await cea('--config', 'mistake.json');

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(message);
    expect(existsSync(join(project, 'started'))).toBe(false);
  });

  it('lists the same options and exit status in its usage text as the README', async () => {
    const readme = readFileSync(join(packageRoot, 'README.md'), 'utf8');
    const block = /## Command line\n\n```\n([\s\S]*?)```\n\n([\s\S]*?)\n\n/.exec(readme);
    expect(block, 'the command line section of the README').not.toBeNull();

    const result = await cea('--help');

    expect(result.status).toBe(0);
    const options = optionLines(result.stdout);
    expect(options.map((line) => line.split(' ')[0])).toEqual(['--config', '--report', '--json', '--version', '-h,']);
    expect(optionLines(block![1]!)).toEqual(options);
    expect(normalized(result.stdout)).toContain(exitStatusSentence);
    expect(normalized(block![2]!)).toContain(exitStatusSentence);
    expect(normalized(result.stdout)).toContain('A report file that cannot be written after the run also exits 1, even when every check passed.');
    expect(normalized(readme)).toContain('When the report cannot be written after the run, the summary and the verdict are still printed, the failure is reported on stderr and the exit status is 1.');
  });
});
