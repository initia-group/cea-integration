import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const outputLines = 40;
const stopTimeoutMs = 10_000;
/** How long the output of an exited application may take to arrive. */
const drainTimeoutMs = 1_000;

export class ApplicationStartError extends Error {
  constructor(message: string, readonly output: readonly string[]) {
    super(message);
    this.name = 'ApplicationStartError';
  }
}

/** The developer's application, started with its own process group. */
export interface ApplicationProcess {
  /** The last lines the application wrote to stdout and stderr. */
  output(): readonly string[];
  /** How the application exited, for example `exit code 1` or `signal SIGKILL`; undefined while it runs. */
  exit(): string | undefined;
  /** Waits at most the given time for the application to exit; returns how it exited, or undefined while it still runs. */
  exitWithin(milliseconds: number): Promise<string | undefined>;
  stop(): Promise<void>;
}

/** Signals that end the run; the application's process group is stopped before the process exits. */
const interruptions = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
type Interruption = (typeof interruptions)[number];

interface Running {
  /** Stops the process group gracefully, escalating to SIGKILL after a timeout. */
  readonly stop: () => Promise<void>;
  /** Kills the process group at once. */
  readonly kill: () => void;
}

/** The applications that run at the moment, for the interruption handler. */
const running = new Set<Running>();
let interrupted = false;

/**
 * Stops every running application, then ends the process with the status a
 * shell reports for the signal (128 + its number), as the default action
 * would. A second interruption kills the applications at once. A host that
 * handles the signal itself (for example the MCP server) keeps that decision:
 * the process exits only when no other handler listens.
 */
const onInterruption = (signal: Interruption): void => {
  const exits = process.listenerCount(signal) === 1;
  const status = 128 + constants.signals[signal];
  if (interrupted) {
    for (const application of running) application.kill();
    if (exits) process.exit(status);
    return;
  }
  interrupted = true;
  void Promise.allSettled([...running].map((application) => application.stop())).then(() => {
    interrupted = false;
    if (exits) process.exit(status);
  });
};
const handlers = new Map(interruptions.map((signal) => [signal, () => { onInterruption(signal); }] as const));

/** Registers a started application until it stopped; the interruption handlers listen while any runs. */
function track(application: Running): () => void {
  if (running.size === 0) for (const [signal, handler] of handlers) process.on(signal, handler);
  running.add(application);
  return () => {
    if (!running.delete(application)) return;
    if (running.size === 0) for (const [signal, handler] of handlers) process.off(signal, handler);
  };
}

/** Whether anything answers HTTP at the URL. */
async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2_000) });
    await response.arrayBuffer().catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts the command in a shell and waits until the readiness URL answers 2xx.
 * Refuses to start when something already answers at the readiness URL, as
 * the checks would then talk to that process instead of the application.
 */
export async function startApplication(options: {
  readonly command: string;
  readonly directory: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly readinessUrl: string;
  readonly readinessTimeoutMs: number;
}): Promise<ApplicationProcess> {
  if (await answers(options.readinessUrl)) {
    throw new ApplicationStartError(`Another process already answers at ${options.readinessUrl} before the application started; ` +
      'stop it or choose a free port in baseUrl. Nothing was checked.', []);
  }
  const lines: string[] = [];
  const keep = (complete: readonly string[]): void => {
    lines.push(...complete.filter((line) => line.trim() !== ''));
    lines.splice(0, Math.max(0, lines.length - outputLines));
  };
  const child = spawn(options.command, {
    cwd: options.directory,
    env: options.environment,
    shell: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // A line may cross chunk boundaries: each stream keeps its unfinished line
  // until its newline or the end of the stream, so it is reported whole.
  const drained = [child.stdout, child.stderr].map((stream) => {
    let unfinished = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      const parts = (unfinished + chunk).split('\n');
      unfinished = parts.pop() ?? '';
      keep(parts);
    });
    return new Promise<void>((accept) => {
      const finish = (): void => {
        keep([unfinished]);
        unfinished = '';
        accept();
      };
      stream.once('end', finish);
      stream.once('close', finish);
    });
  });
  /** Waits briefly for the rest of the output of an exited application. */
  const settled = async (): Promise<readonly string[]> => {
    await Promise.race([Promise.all(drained), delay(drainTimeoutMs, undefined, { ref: false })]);
    return [...lines];
  };
  let exit: string | undefined;
  const exited = new Promise<void>((accept) => {
    child.once('error', (failure) => { exit = failure.message; accept(); });
    child.once('exit', (code, signal) => { exit = signal === null ? `exit code ${code}` : `signal ${signal}`; accept(); });
  });

  const signal = (name: NodeJS.Signals): void => {
    try {
      if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, name);
      else child.kill(name);
    } catch {
      // Already gone.
    }
  };
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      // The shell may have exited while processes it started still run in its group.
      signal('SIGTERM');
      if (exit === undefined) {
        const stopped = await Promise.race([exited.then(() => true), delay(stopTimeoutMs, false, { ref: false })]);
        if (!stopped) {
          signal('SIGKILL');
          await exited;
        }
      }
      untrack();
    })();
    return stopping;
  };
  const untrack = track({ stop, kill: () => { signal('SIGKILL'); } });
  const application: ApplicationProcess = {
    output: () => [...lines],
    exit: () => exit,
    exitWithin: async (milliseconds) => {
      await Promise.race([exited, delay(milliseconds, undefined, { ref: false })]);
      return exit;
    },
    stop,
  };

  const deadline = Date.now() + options.readinessTimeoutMs;
  while (exit === undefined) {
    try {
      const response = await fetch(options.readinessUrl, { redirect: 'manual', signal: AbortSignal.timeout(2_000) });
      await response.arrayBuffer().catch(() => undefined);
      if (response.ok) return application;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) {
      await stop();
      throw new ApplicationStartError(
        `The application did not answer 2xx at ${options.readinessUrl} within ${options.readinessTimeoutMs / 1_000} s.`, await settled());
    }
    await Promise.race([exited, delay(200)]);
  }
  await stop();
  throw new ApplicationStartError(`The application stopped before it was ready (${exit}).`, await settled());
}
