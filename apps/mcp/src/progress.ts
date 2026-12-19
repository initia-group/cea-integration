import type { ServerContext } from '@modelcontextprotocol/server';

/**
 * Interval of the progress notifications of long-running tools. MCP clients
 * built on the SDK fail a request after 60 seconds by default unless a
 * progress notification resets the timeout; 15 seconds keeps every gap well
 * below the 30 seconds the specification allows.
 */
export const defaultProgressInterval = 15_000;

/**
 * Runs a long-running tool action and, while it runs, sends an MCP progress
 * notification every `intervalMs` if the client asked for progress with a
 * progress token. `message` describes what the tool is waiting for.
 */
export async function withProgress<T>(
  context: ServerContext,
  intervalMs: number,
  message: (elapsedSeconds: number) => string,
  action: () => Promise<T>,
): Promise<T> {
  const progressToken = context.mcpReq._meta?.progressToken;
  if (progressToken === undefined) return await action();
  const start = Date.now();
  let progress = 0;
  const timer = setInterval(() => {
    progress += 1;
    const elapsedSeconds = Math.round((Date.now() - start) / 1000);
    context.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress, message: message(elapsedSeconds) } })
      .catch(() => undefined);
  }, intervalMs);
  try {
    return await action();
  } finally {
    clearInterval(timer);
  }
}
