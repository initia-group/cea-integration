import { ProviderConfigurationError, ProviderUnavailableError } from '@initia-group/cea-relying-party';

/**
 * The start-up error for a failed discovery of the configured issuer: a
 * configuration error keeps its own message, an unreachable issuer gets
 * guidance to start the local environment, anything else passes unchanged.
 */
export function explainDiscoveryFailure(failure: unknown, issuer: string): unknown {
  if (failure instanceof ProviderConfigurationError) {
    return new Error(`${failure.message}. Check CEA_EXAMPLE_ISSUER.`, { cause: failure });
  }
  if (failure instanceof ProviderUnavailableError) {
    return new Error(`Keycloak issuer ${issuer} is unreachable. Start the CEA environment with npm run dev ` +
      '(or npm run docker:up) and check npm run dev:status.', { cause: failure });
  }
  return failure;
}
