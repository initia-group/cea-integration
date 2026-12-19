import type { Server } from 'node:http';

type Closable = { readonly close: () => Promise<void> };
type Options = { readonly graceMs?: number; readonly forceMs?: number };

/**
 * Stops accepting connections and lets accepted requests finish; remaining
 * HTTP connections end after `graceMs`. Vite closes at the same time: its HMR
 * WebSockets are upgraded sockets that closing HTTP connections does not end,
 * so an open browser tab would otherwise keep the listener open indefinitely.
 *
 * A failed Vite close ends HTTP connections at once and rejects with that
 * failure. The wait for the listener is bounded by `forceMs`, so the caller
 * can always report the failure and terminate.
 */
export async function stopServer(server: Server, vite: Closable, { graceMs = 5_000, forceMs = 10_000 }: Options = {}): Promise<void> {
  server.closeIdleConnections();
  const timers: NodeJS.Timeout[] = [];
  const after = (milliseconds: number, action: () => void): void => {
    const timer = setTimeout(action, milliseconds);
    timer.unref();
    timers.push(timer);
  };
  after(graceMs, () => server.closeAllConnections());
  let viteFailure: unknown;
  const viteClosed = vite.close().catch((failure: unknown) => {
    viteFailure = failure;
    server.closeAllConnections();
  });
  const listenerClosed = new Promise<boolean>(accept => {
    server.close(() => accept(true));
    after(forceMs, () => accept(false));
  });
  let closed: boolean;
  try {
    [, closed] = await Promise.all([viteClosed, listenerClosed]);
  } finally {
    for (const timer of timers) clearTimeout(timer);
  }
  if (viteFailure !== undefined) throw viteFailure;
  if (!closed) throw new Error(`The reference application listener did not close within ${forceMs} ms.`);
}
