import { spawn } from 'node:child_process';

/**
 * Opens `url` in the person's browser. `browser` (CEA_MCP_BROWSER) names an
 * executable that receives the URL as its only argument; tests and automated
 * acceptance runs use it to complete the sign-in without a desktop browser.
 * Failures are ignored: the URL is also written to the server's log.
 */
export function openBrowser(url: string, browser: string | undefined): void {
  const [command, args] = browser !== undefined
    ? [browser, [url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The log line names the URL to open by hand.
  }
}
