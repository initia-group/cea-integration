import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function validatePort(value) {
  const port = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid TCP port: ${value}`);
  }
  return port;
}

function listeners(port) {
  try {
    return [...new Set(execFileSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split(/\s+/).filter(Boolean).map(Number))];
  } catch (error) {
    // lsof uses status 1 for an empty result. Other errors must not look like a free port.
    if (error.status === 1 && !String(error.stderr ?? '').trim() && !String(error.stdout ?? '').trim()) return [];
    throw new Error(`Cannot inspect TCP port ${port}; lsof must be installed and accessible.`, { cause: error });
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function signal(pid, name) {
  try { process.kill(pid, name); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

export async function freePorts(values, { graceMs = 10000, forceMs = 2000, log = console.log } = {}) {
  const ports = [...new Set(values.map(validatePort))].filter((port) => port !== 0);
  const pids = [...new Set(ports.flatMap(listeners))];
  if (pids.includes(process.pid)) throw new Error('Refusing to stop the port cleanup process itself.');
  for (const pid of pids) {
    log(`Stopping PID ${pid} listening on TCP port(s) ${ports.join(', ')} (SIGTERM).`);
    signal(pid, 'SIGTERM');
  }
  let deadline = Date.now() + graceMs;
  while (pids.some(alive) && Date.now() < deadline) await delay(50);
  for (const pid of pids.filter(alive)) {
    log(`PID ${pid} did not stop within ${graceMs} ms; sending SIGKILL.`);
    signal(pid, 'SIGKILL');
  }
  deadline = Date.now() + forceMs;
  while (ports.some((port) => listeners(port).length > 0)) {
    if (Date.now() >= deadline) throw new Error(`TCP port(s) ${ports.join(', ')} could not be released.`);
    await delay(50);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length < 3) throw new Error('Usage: node scripts/free-ports.mjs <port> [port...]');
    await freePorts(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
