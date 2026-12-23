import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { freePorts, validatePort } from './free-ports.mjs';

const defaults = { api: 3000, ui: 5173, storybook: 6006, architecture: 4174, vitest: 51204, example: 4100 };

function option(args, names, optionalValue = false) {
  let value;
  for (let index = 0; index < args.length; index++) {
    for (const name of names) {
      if (args[index] === name) {
        const next = args[index + 1];
        if (next === undefined || /^--?[a-z]/i.test(next)) {
          if (!optionalValue) throw new Error(`Missing value for ${name}`);
          value = 'true';
        } else value = next;
      }
      else if (args[index].startsWith(`${name}=`)) value = args[index].slice(name.length + 1);
    }
  }
  return value;
}

export function startupPorts(target, args, env = process.env) {
  if (!Object.hasOwn(defaults, target)) throw new Error(`Unknown server target: ${target}`);
  // The API entry point has a fixed port and does not accept a port CLI option.
  if (target === 'api') return [defaults.api];
  // The reference application (apps/example) takes its port from CEA_EXAMPLE_PORT, as its configuration does.
  if (target === 'example') return [validatePort(env.CEA_EXAMPLE_PORT?.trim() || defaults.example)];
  if (target === 'vitest') {
    const apiPort = option(args, ['--api.port']);
    const api = option(args, ['--api'], true);
    const uiDisabled = args.includes('--no-ui') || args.includes('--ui=false');
    const uiEnabled = !uiDisabled && args.some((arg) => arg === '--ui' || arg.startsWith('--ui='));
    const apiEnabled = (api !== undefined && api !== 'false' && !args.includes('--no-api')) || apiPort !== undefined;
    if (!uiEnabled && !apiEnabled) return [];
    if (apiPort !== undefined) return [validatePort(apiPort)];
    if (api !== undefined && /^\d+$/.test(api)) return [validatePort(api)];
    return [defaults.vitest];
  }
  return [validatePort(option(args, ['--port', '-p']) ?? defaults[target])];
}

async function runWithFreePort(target, command, args) {
  await freePorts(startupPorts(target, args));
  const child = spawn(command, args, { stdio: 'inherit', env: process.env });
  const forward = (signal) => { child.kill(signal); };
  const onInterrupt = () => forward('SIGINT');
  const onTerminate = () => forward('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  try {
    return await new Promise((accept, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => accept(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)));
    });
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [target, separator, command, ...args] = process.argv.slice(2);
    if (separator !== '--' || !command) throw new Error('Usage: run-with-free-port.mjs <target> -- <command> [args...]');
    process.exitCode = await runWithFreePort(target, command, args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
