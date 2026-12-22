import {
  createDevelopmentMemoryLock, createDevelopmentMemoryReplayLedger, createDevelopmentMemorySessionStore,
  defaultEndedSessionRetentionMs,
} from './index.js';
import { describeStorageContract } from './testing/storage-contract.js';

// The development implementations against the storage contract. One process
// is the only instance, so the "other instance" shares the same lock.
describeStorageContract('development memory', async () => {
  const lock = createDevelopmentMemoryLock();
  return {
    sessions: createDevelopmentMemorySessionStore(),
    replayLedger: createDevelopmentMemoryReplayLedger(),
    lock,
    otherInstanceLock: lock,
    endedRetentionMs: defaultEndedSessionRetentionMs,
  };
});
