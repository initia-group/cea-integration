// Public API of @initia-group/cea-relying-party. Obligation identifiers refer
// to the CEA integration contract (docs/integration-contract.md).
export { versionKinds } from './claims.js';
export type { CeaVersions, SessionIdentity, VersionKind } from './claims.js';
export { logoutEndsSession } from './version-boundary.js';
export type { LogoutTarget } from './version-boundary.js';
export { createTokenValidator, defaultClockToleranceSeconds, logoutTokenType, signingAlgorithm } from './token-validation.js';
export type {
  AccessTokenValidation, IdTokenExpectations, IdTokenValidation, LogoutTokenValidation, TokenValidator, TokenValidatorSettings,
} from './token-validation.js';
export { ProviderConfigurationError, ProviderUnavailableError, discoverCeaProvider, isLoopback } from './provider.js';
export type { AuthorizationTransaction, CeaProvider, ProviderSettings, TokenResult, TokenSet } from './provider.js';
export type { LocalSession, Lock, PendingSignIn, ReplayLedger, SessionAddress, SessionStore, StoredSession } from './storage.js';
export { defaultEndedSessionRetentionMs } from './storage.js';
export {
  createDevelopmentMemoryLock, createDevelopmentMemoryReplayLedger, createDevelopmentMemorySessionStore,
} from './development-memory.js';
export { createSessionCoordinator, defaultSignInLifetimeMs } from './session-coordinator.js';
export type {
  AuthorizeResult, CompleteSignInResult, LogoutDeliveryResult, SessionCoordinator, SessionCoordinatorSettings,
  StartSignInResult,
} from './session-coordinator.js';
