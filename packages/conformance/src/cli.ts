#!/usr/bin/env node
import { constants, realpathSync } from 'node:fs';
import { access, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { ConformanceConfigError, configFileName, loadConformanceConfig } from './config.js';
import { contractVersion } from './contract.js';
import { formatSummary, packageVersion, runConformance } from './run.js';

// The README's "Command line" section lists the same options and exit status; a test compares them.
const usage = `Usage: cea-conformance [--config <file>] [--report <file>] [--json]

Starts your application against a built-in test issuer and checks it against
the CEA integration contract ${contractVersion}. Needs no CEA account and no network.

  --config <file>  Conformance configuration (default: ./${configFileName})
  --report <file>  Also write the JSON report to this file
  --json           Print the JSON report on stdout and the summary on stderr
  --version        Print the package and contract version
  -h, --help       Show this help

Exit status: 0 when every applicable check passed, 1 when a check failed or
was skipped or the application did not start, 2 on a usage or configuration
error. A report file that cannot be written after the run also exits 1, even
when every check passed. Interrupted, it exits with 128 plus the signal number after stopping
the application.`;

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const processIo: CliIo = {
  stdout: (text) => { process.stdout.write(`${text}\n`); },
  stderr: (text) => { process.stderr.write(`${text}\n`); },
};

/** Runs the command line; returns the exit status. */
export async function runCli(args: readonly string[], io: CliIo = processIo): Promise<number> {
  let options: { config?: string; report?: string; json?: boolean; help?: boolean; version?: boolean };
  try {
    ({ values: options } = parseArgs({
      args: [...args],
      options: {
        config: { type: 'string' },
        report: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (failure) {
    io.stderr(`${failure instanceof Error ? failure.message : String(failure)}\n\n${usage}`);
    return 2;
  }
  if (options.help) {
    io.stdout(usage);
    return 0;
  }
  if (options.version) {
    io.stdout(`${packageVersion} (integration contract ${contractVersion})`);
    return 0;
  }
  let loaded: Awaited<ReturnType<typeof loadConformanceConfig>>;
  try {
    loaded = await loadConformanceConfig(options.config ?? configFileName);
  } catch (failure) {
    if (!(failure instanceof ConformanceConfigError)) throw failure;
    io.stderr(`Configuration error: ${failure.message}`);
    return 2;
  }
  const reportFile = options.report === undefined ? undefined : resolve(options.report);
  if (reportFile !== undefined && !await writable(reportFile)) {
    io.stderr(`Usage error: cannot write the report to ${reportFile}: the directory is missing or not writable, or the file is not writable.`);
    return 2;
  }
  const report = await runConformance(loaded);
  const json = JSON.stringify(report, null, 2);
  if (options.json) {
    io.stdout(json);
    io.stderr(formatSummary(report));
  } else {
    io.stdout(formatSummary(report));
  }
  if (reportFile !== undefined) {
    try {
      await writeFile(reportFile, `${json}\n`);
    } catch (failure) {
      // The run's result stays on the console; the requested report is missing, so the run does not pass.
      io.stderr(`Cannot write the report to ${reportFile}: ${failure instanceof Error ? failure.message : String(failure)}`);
      return 1;
    }
  }
  return report.verdict === 'passed' ? 0 : 1;
}

/** Whether the report file can be written: an existing writable file, or a new one in a writable directory. */
async function writable(file: string): Promise<boolean> {
  const existing = await stat(file).catch(() => undefined);
  try {
    if (existing !== undefined) {
      if (!existing.isFile()) return false;
      await access(file, constants.W_OK);
    } else {
      if (!(await stat(dirname(file))).isDirectory()) return false;
      await access(dirname(file), constants.W_OK | constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

// npm links the bin; compare real paths so that the link starts the command too.
const invokedDirectly = (): boolean => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (invokedDirectly()) {
  runCli(process.argv.slice(2)).then((status) => { process.exitCode = status; }, (failure: unknown) => {
    console.error(failure instanceof Error ? failure.message : failure);
    process.exitCode = 1;
  });
}
