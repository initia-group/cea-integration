import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createPortAllocator, fixturePort, portBlock, reservedPorts, workerCount } from './fixture-port.js';

// The fixture ports of the conformance tests (#343): taken from a reserved range that no `listen(0)`
// is given, a disjoint block per Vitest worker, counted up within the worker.

const servers: Server[] = [];

async function listen(port: number, host: string): Promise<Server> {
  const server = createServer();
  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(port, host, accept);
  });
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((accept) => server.close(accept))));
});

/** The first port of the ephemeral range this machine gives a `listen(0)`, if the platform tells it. */
function ephemeralFirstPort(): number | undefined {
  if (process.platform === 'linux') return Number(readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().split(/\s+/)[0]);
  if (process.platform === 'darwin') return Number(execFileSync('sysctl', ['-n', 'net.inet.ip.portrange.first'], { encoding: 'utf8' }).trim());
  return undefined;
}

describe('the fixture port allocator', () => {
  it('takes ports from a range below the ephemeral ranges of Linux, macOS and this machine', () => {
    expect(reservedPorts.first).toBeGreaterThanOrEqual(1024);
    expect(reservedPorts.last).toBeLessThan(32_768);
    expect(reservedPorts.last).toBeLessThan(49_152);
    const ephemeral = ephemeralFirstPort();
    if (ephemeral !== undefined) expect(reservedPorts.last, 'the reserved range overlaps this machine\'s ephemeral range').toBeLessThan(ephemeral);
  });

  it('never hands out a port that a concurrent listen(0) is given', async () => {
    const [handedOut, given] = await Promise.all([
      Promise.all(Array.from({ length: 3 }, () => fixturePort())),
      Promise.all(Array.from({ length: 200 }, async () => {
        const server = await listen(0, '127.0.0.1');
        return (server.address() as AddressInfo).port;
      })),
    ]);

    expect(given.filter((port) => port >= reservedPorts.first && port <= reservedPorts.last)).toEqual([]);
    expect(given.filter((port) => handedOut.includes(port))).toEqual([]);
  });

  it('gives every Vitest worker its own block, so no other worker hands out the same port', async () => {
    const blocks = Array.from({ length: workerCount }, (_, index) => portBlock(index + 1));

    for (const [index, block] of blocks.entries()) {
      expect(block.first).toBeGreaterThanOrEqual(reservedPorts.first);
      expect(block.last).toBeLessThanOrEqual(reservedPorts.last);
      if (index > 0) expect(block.first).toBeGreaterThan(blocks[index - 1]!.last);
    }
    const ofWorker = portBlock(Number(process.env.VITEST_POOL_ID));
    const port = await fixturePort();
    expect(port).toBeGreaterThanOrEqual(ofWorker.first);
    expect(port).toBeLessThanOrEqual(ofWorker.last);
  });

  it('refuses a worker whose block would leave the reserved range, or an unknown worker', () => {
    expect(workerCount).toBeGreaterThanOrEqual(32);
    expect(() => portBlock(workerCount + 1)).toThrow(/VITEST_POOL_ID/);
    expect(() => portBlock(0)).toThrow(/VITEST_POOL_ID/);
    expect(() => portBlock(Number.NaN)).toThrow(/VITEST_POOL_ID/);
  });

  it('hands out no port twice within a worker, also to concurrent callers', async () => {
    const next = createPortAllocator(portBlock(1), async () => false);

    const ports = await Promise.all(Array.from({ length: 50 }, () => next()));

    expect(new Set(ports).size).toBe(50);
    expect(ports).toEqual(Array.from({ length: 50 }, (_, index) => portBlock(1).first + index));
  });

  it('skips a port that is busy at selection, on any address a fixture could listen on', async () => {
    const block = portBlock(Number(process.env.VITEST_POOL_ID));
    const busy = [block.last - 3, block.last - 2];
    await listen(busy[0]!, 'localhost');
    await listen(busy[1]!, '0.0.0.0');
    const next = createPortAllocator({ first: block.last - 3, last: block.last - 1 });

    expect(await next()).toBe(block.last - 1);
  });

  it('reports a worker that has handed out its whole block', async () => {
    const next = createPortAllocator({ first: 20_000, last: 20_001 }, async () => false);
    await next();
    await next();

    await expect(next()).rejects.toThrow(/20000–20001/);
  });
});
