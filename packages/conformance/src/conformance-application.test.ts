import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { formatSummary, runConformance } from './run.js';
import { fixtureConfig, fixtureDirectory } from './testing/fixture-defects.js';
import { fixturePort } from './testing/fixture-port.js';

// The conformance test reports an application that does not start, exits, is not the one that answers,
// or cannot be talked to.

describe('the conformance test', () => {
  it('reports an application that does not start, with its output', async () => {
    const port = await fixturePort();
    const report = await runConformance({
      config: { ...fixtureConfig(port), startCommand: 'echo "cannot start: missing configuration" && exit 3' },
      directory: fixtureDirectory,
      readinessTimeoutMs: 20_000,
    });

    expect(report.verdict).toBe('failed');
    expect(report.checks).toEqual([]);
    expect(report.error?.message).toMatch(/stopped before it was ready/);
    expect(report.error?.applicationOutput).toContain('cannot start: missing configuration');
  });

  it('stops checking and reports an application that exits during the run, with its exit and output', async () => {
    const port = await fixturePort();
    const report = await runConformance({
      config: fixtureConfig(port),
      directory: fixtureDirectory,
      environment: { PORT: String(port), CEA_FIXTURE_CRASH_ON_CALLBACK: 'true' },
      readinessTimeoutMs: 20_000,
    });

    expect(report.verdict).toBe('failed');
    expect(report.error?.message).toMatch(/exited during the run \(exit code 7\)/);
    expect(report.error?.applicationOutput).toContain('fatal: the session store is unreachable');
    expect(report.checks.filter((check) => check.verdict === 'failed' || check.verdict === 'skipped')).toEqual([]);
    expect(report.checks.map((check) => check.id)).not.toContain('sign-in');
  });

  it('checks nothing and names the URL when another process already answers at the readiness URL', async () => {
    const port = await fixturePort();
    const foreign = createServer((_request, response) => { response.end('the developer\'s dev server'); });
    await new Promise<void>((accept) => foreign.listen(port, 'localhost', accept));
    try {
      const report = await runConformance({
        config: { ...fixtureConfig(port), startCommand: 'echo "started" && sleep 30' },
        directory: fixtureDirectory,
        readinessTimeoutMs: 20_000,
      });

      expect(report.verdict).toBe('failed');
      expect(report.checks).toEqual([]);
      expect(report.error?.message).toContain(`http://localhost:${port}/ready`);
      expect(report.error?.message).toMatch(/already answers/);
    } finally {
      foreign.close();
    }
  });

  it('reports a line the application writes in two writes as one line', async () => {
    const port = await fixturePort();
    const report = await runConformance({
      config: { ...fixtureConfig(port), startCommand: "printf 'CLIENT_SECRET=first-'; sleep 0.3; printf 'second\\nlast'; sleep 0.3; exit 3" },
      directory: fixtureDirectory,
      readinessTimeoutMs: 20_000,
    });

    expect(report.error?.applicationOutput).toEqual(['CLIENT_SECRET=first-second', 'last']);
  });

  it('names the contract section of every failed or skipped check and a hint for a failure caused by an exception', async () => {
    const port = await fixturePort();
    // Ready, but drops the connection of every other request, so that the sign-in check meets an exception.
    const application = `require('node:http').createServer((request, response) => request.url === '/ready' ` +
      `? response.end('ok') : request.socket.destroy()).listen(${port}, 'localhost')`;
    const report = await runConformance({
      config: { ...fixtureConfig(port), startCommand: `"${process.execPath}" -e "${application}"` },
      directory: fixtureDirectory,
      readinessTimeoutMs: 20_000,
    });

    const signIn = report.checks.find((check) => check.id === 'sign-in');
    expect(signIn).toMatchObject({ verdict: 'failed', contractSectionHeading: 'Sign-in' });
    expect(signIn?.observations.join(' ')).toMatch(/could not talk to the application/);
    expect(signIn?.hint).toMatch(/\S/);
    const summary = formatSummary(report);
    const unsuccessful = report.checks.filter((check) => check.verdict === 'failed' || check.verdict === 'skipped');
    expect(unsuccessful.filter((check) => check.verdict === 'skipped').length).toBeGreaterThan(0);
    const blocks = summary.split(/\n(?=\S)/);
    for (const check of unsuccessful) {
      const block = blocks.find((text) => text.includes(` ${check.title}`));
      expect(block, check.id).toContain(`See ${check.contractSectionHeading}: ${check.contractSection}`);
    }
  });
});
