import { createServer, request } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { describe, expect, it } from 'vitest';
import { stopServer } from './shutdown.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const failingVite = { close: () => Promise.reject(new Error('vite close failed')) };

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>(accept => server.listen(0, '127.0.0.1', accept));
  return (server.address() as AddressInfo).port;
}

/** A listener kept open by an upgraded connection, like a browser's HMR WebSocket. */
async function heldUpgrade(): Promise<{ server: ReturnType<typeof createServer>; release: () => void }> {
  const held: Socket[] = [];
  const server = createServer();
  server.on('upgrade', (_request, socket: Socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n');
    held.push(socket);
  });
  const port = await listen(server);
  await new Promise<void>(accept => {
    request({ port, host: '127.0.0.1', headers: { Connection: 'Upgrade', Upgrade: 'test' } })
      .on('upgrade', (_response, socket) => { held.push(socket); accept(); }).end();
  });
  return { server, release: () => { for (const socket of held) socket.destroy(); } };
}

describe('stopServer', () => {
  it('ends the listener while an open browser tab holds a Vite HMR WebSocket', async () => {
    const server = createServer();
    const vite = await createViteServer({
      root,
      configFile: resolve(root, 'vite.config.ts'),
      appType: 'spa',
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: { server } },
    });
    server.on('request', vite.middlewares);
    const port = await listen(server);
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`, 'vite-hmr');
    await new Promise((accept, reject) => {
      socket.addEventListener('open', accept, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    const closed = new Promise<void>(accept => server.once('close', () => accept()));

    await stopServer(server, vite, { graceMs: 200 });

    await expect(closed).resolves.toBeUndefined();
    expect(server.listening).toBe(false);
  }, 15_000);

  it('lets an accepted request finish before the listener ends', async () => {
    let release: (() => void) | undefined;
    const server = createServer((_request, response) => {
      release = () => { response.end('done'); };
    });
    const port = await listen(server);
    const pending = fetch(`http://127.0.0.1:${port}/`);
    await expect.poll(() => release !== undefined).toBe(true);
    let viteClosed = false;

    const stopped = stopServer(server, { close: async () => { viteClosed = true; } }, { graceMs: 5_000 });
    release?.();

    await expect((await pending).text()).resolves.toBe('done');
    await stopped;
    expect(viteClosed).toBe(true);
    expect(server.listening).toBe(false);
  });

  it('reports a failed Vite close and still ends open HTTP connections', async () => {
    const server = createServer(() => { /* never answers */ });
    const port = await listen(server);
    const pending = fetch(`http://127.0.0.1:${port}/`).then(() => 'answered', () => 'closed');
    await expect.poll(() => new Promise<number>(accept => server.getConnections((_error, count) => accept(count)))).toBe(1);

    await expect(stopServer(server, failingVite, { graceMs: 5_000, forceMs: 1_000 })).rejects.toThrow('vite close failed');

    expect(server.listening).toBe(false);
    await expect(pending).resolves.toBe('closed');
  });

  it('reports a listener that does not close within forceMs', async () => {
    const held = await heldUpgrade();
    await expect(stopServer(held.server, { close: async () => {} }, { graceMs: 100, forceMs: 300 }))
      .rejects.toThrow('The reference application listener did not close within 300 ms.');
    held.release();
  });

  it('settles after forceMs and reports the Vite failure when an upgraded connection keeps the listener open', async () => {
    const held = await heldUpgrade();
    const started = Date.now();

    await expect(stopServer(held.server, failingVite, { graceMs: 100, forceMs: 300 })).rejects.toThrow('vite close failed');

    expect(Date.now() - started).toBeLessThan(2_000);
    held.release();
  });
});
