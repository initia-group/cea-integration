import { describe, expect, it } from 'vitest';
import { ProviderUnavailableError, discoverCeaProvider } from '@initia-group/cea-relying-party';
import { explainDiscoveryFailure } from './discovery.js';

const issuer = 'http://localhost:58080/realms/cea';

describe('discovery failures at start-up', () => {
  it('reports a configuration error with its own message instead of an unreachable issuer', async () => {
    const failure = await discoverCeaProvider({ issuer: 'http://login.example/realms/cea', clientId: 'app', clientSecret: 's' })
      .catch((error: unknown) => error);
    const explained = explainDiscoveryFailure(failure, 'http://login.example/realms/cea');
    expect((explained as Error).message).toContain((failure as Error).message);
    expect((explained as Error).message).not.toContain('unreachable');
  });

  it('reports an unreachable issuer with guidance to start the environment', () => {
    expect((explainDiscoveryFailure(new ProviderUnavailableError(), issuer) as Error).message)
      .toBe(`Keycloak issuer ${issuer} is unreachable. Start the CEA environment with npm run dev ` +
        '(or npm run docker:up) and check npm run dev:status.');
  });

  it('passes other failures on unchanged', () => {
    const other = new Error('Untrusted OIDC endpoint');
    expect(explainDiscoveryFailure(other, issuer)).toBe(other);
  });
});
