import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateApplicationInput } from './oidc-rules.js';
import { readSettings } from './settings.js';

// URL.parse exists from Node.js 22.1 on; the server must not depend on it
// (#311): without it, it stopped at startup with "URL.parse is not a function".
describe('without URL.parse', () => {
  const urlStatics = URL as { parse?: unknown };
  const parse = urlStatics.parse;
  beforeAll(() => { delete urlStatics.parse; });
  afterAll(() => { urlStatics.parse = parse; });

  it('reads the CEA base URL and rejects an invalid one', () => {
    expect(readSettings([], { CEA_BASE_URL: 'https://cea.example/' }, '/work/project', 'linux').ceaBaseUrl).toBe('https://cea.example');
    expect(() => readSettings([], { CEA_BASE_URL: 'not a url' }, '/work/project', 'linux')).toThrow(/Invalid CEA base URL "not a url"/);
  });

  it('validates the OIDC configuration', () => {
    expect(validateApplicationInput({ oidcConfiguration: {
      clientType: 'confidential', redirectUris: ['https://app.example/callback', 'https://app.example:99999/callback'],
      backChannelLogoutUrl: 'https://app.example/logout',
    } }, { allowLoopbackBackChannelLogout: false }).map((problem) => problem.field)).toEqual(['oidcConfiguration.redirectUris[1]']);
  });
});
