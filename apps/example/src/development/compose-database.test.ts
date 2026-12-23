import { describe, expect, it } from 'vitest';
import { startComposeDatabase } from './compose-database.js';

function fakeCompose(running: boolean) {
  const calls: string[] = [];
  return {
    calls,
    compose: {
      isRunning: async () => { calls.push('isRunning'); return running; },
      up: async () => { calls.push('up'); return undefined; },
    },
  };
}

describe('the Compose database of the development command', () => {
  it('starts the database when its port is free', async () => {
    const { calls, compose } = fakeCompose(false);
    await startComposeDatabase({ env: {}, compose, portInUse: async () => false });
    expect(calls).toEqual(['isRunning', 'up']);
  });

  it('starts the database when its own container already holds the port', async () => {
    const { calls, compose } = fakeCompose(true);
    await startComposeDatabase({ env: {}, compose, portInUse: async () => true });
    expect(calls).toEqual(['isRunning', 'up']);
  });

  it('fails with guidance and stops nothing when another process holds the port', async () => {
    const { calls, compose } = fakeCompose(false);
    const checked: number[] = [];
    await expect(startComposeDatabase({
      env: { CEA_EXAMPLE_POSTGRES_PORT: '54400' }, compose,
      portInUse: async (port) => { checked.push(port); return true; },
    })).rejects.toThrow(/Port 54400 on 127\.0\.0\.1 is already in use.*CEA_EXAMPLE_POSTGRES_PORT/s);
    expect(checked).toEqual([54400]);
    expect(calls).toEqual(['isRunning']);
  });

  it('retries a failed start and then fails with guidance', async () => {
    let attempts = 0;
    const compose = { isRunning: async () => false, up: async () => { attempts++; return 'exit code 1'; } };
    await expect(startComposeDatabase({ env: {}, compose, portInUse: async () => false, retryDelayMs: 0 }))
      .rejects.toThrow(/did not start.*exit code 1.*CEA_EXAMPLE_DATABASE_URL/s);
    expect(attempts).toBe(3);
  });
});
