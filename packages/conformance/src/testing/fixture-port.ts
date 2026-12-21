import { createServer } from 'node:net';

// Fixture ports of the conformance tests (#339, #343).
//
// Why not a port from `listen(0)`: the former helper bound port 0, read the
// port it was given and released it at once. The run then starts its test
// issuer with `listen(0)`, checks whether anything answers at the readiness URL
// (any HTTP answer counts, also a 404 of a test issuer) and only then starts
// the fixture. In that window any `listen(0)` (the run's own test issuer, a
// parallel conformance run, the MCP or relying-party tests in the same Vitest
// run) could be given the released port, since it lies in the ephemeral
// range; the failed run of #339 reported port 36741. A fixture outliving its
// test is ruled out as the cause: while it still listens on the port, binding
// that port fails, so the helper never returned it.
//
// Instead the ports come from a reserved range below the ephemeral ranges of
// Linux (32768–60999) and macOS (49152–65535), which no `listen(0)` is given.
// Every Vitest worker (`VITEST_POOL_ID`, 1 to maxWorkers, unique among the
// workers running at once in one Vitest run) owns a disjoint block of it and
// counts up within the block, so no port is handed out twice at the same
// time. A port that is busy at selection, for example held by a process
// outside the tests, is skipped.
//
// Limits: the blocks are disjoint within one Vitest run. Two Vitest runs at
// the same time (two worktrees, say) reuse the same pool ids and blocks; the
// busy check then avoids a port the other run already listens on, but not one
// it has handed out and not yet bound. With isolation per test file, every
// file of a worker counts from the start of its block again; the fixtures of
// the previous file have stopped by then.

export interface PortBlock {
  readonly first: number;
  readonly last: number;
}

/** The reserved range, below every ephemeral range in use. */
export const reservedPorts: PortBlock = { first: 20_000, last: 32_767 };

/** The ports of one Vitest worker; far more than the fixture runs of a test file. */
const portsPerWorker = 250;

/** The Vitest workers the reserved range has a block for (51), more than the cores of common machines. */
export const workerCount = Math.floor((reservedPorts.last - reservedPorts.first + 1) / portsPerWorker);

/** The block of the Vitest worker with this pool id. */
export function portBlock(poolId: number): PortBlock {
  if (!Number.isInteger(poolId) || poolId < 1 || poolId > workerCount) {
    throw new Error(`VITEST_POOL_ID ${poolId} has no fixture port block; the reserved ports ` +
      `${reservedPorts.first}–${reservedPorts.last} have room for ${workerCount} workers of ${portsPerWorker} ports.`);
  }
  const first = reservedPorts.first + (poolId - 1) * portsPerWorker;
  return { first, last: first + portsPerWorker - 1 };
}

/**
 * The addresses a fixture may listen on: `localhost` resolves to one of the
 * loopback addresses, and a wildcard listener holds the port on all of them.
 * Each is probed on its own, since with SO_REUSEADDR (macOS) a specific
 * address can be bound while the wildcard holds the port, and the reverse.
 */
const probedHosts = ['127.0.0.1', '::1', '0.0.0.0', '::'];

/** The binding error of a host this machine does not have, such as `::1` without IPv6. */
const unavailable = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);

async function busyOn(port: number, host: string): Promise<boolean> {
  const server = createServer();
  return new Promise<boolean>((accept, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') accept(true);
      else if (error.code !== undefined && unavailable.has(error.code)) accept(false);
      else reject(error);
    });
    server.listen(port, host, () => {
      server.close(() => accept(false));
    });
  });
}

/** Whether another listener holds the port on any address a fixture could listen on. */
async function portIsBusy(port: number): Promise<boolean> {
  for (const host of probedHosts) {
    if (await busyOn(port, host)) return true;
  }
  return false;
}

/**
 * Hands out the ports of the block in order, skipping busy ones. The counter
 * moves before the busy check awaits, so concurrent callers of one worker
 * never get the same port.
 */
export function createPortAllocator(block: PortBlock, isBusy: (port: number) => Promise<boolean> = portIsBusy): () => Promise<number> {
  let next = block.first;
  return async () => {
    while (next <= block.last) {
      const port = next;
      next += 1;
      if (!(await isBusy(port))) return port;
    }
    throw new Error(`Every fixture port of this worker, ${block.first}–${block.last}, is handed out or busy.`);
  };
}

let allocator: (() => Promise<number>) | undefined;

/** A fixture port of this Vitest worker that no `listen(0)` and no other worker can be given. */
export async function fixturePort(): Promise<number> {
  allocator ??= createPortAllocator(portBlock(Number(process.env.VITEST_POOL_ID)));
  return allocator();
}
