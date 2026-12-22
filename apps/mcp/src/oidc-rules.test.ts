import { describe, expect, it } from 'vitest';
import { validateApplicationInput } from './oidc-rules.js';

// Decision 2026-12-21 (#373). CEA's domain and management UI test the same
// loopback cases; keep the three tables identical.
describe('back-channel logout URL of a confidential client', () => {
  it.each([
    [['http://localhost:3000/auth/callback'], true],
    [['http://127.0.0.1:3000/callback', 'https://localhost:8443/callback'], true],
    [['https://[::1]:8443/callback', 'http://LOCALHOST/callback'], true],
    [['https://app.example/callback'], false],
    [['http://localhost:3000/callback', 'https://app.example/callback'], false],
    [['https://localhost.app.example/callback'], false],
    [['https://127.0.0.2/callback'], false],
    [[], false],
  ])('may be left out for redirect URIs %j: %s', (redirectUris, optional) => {
    const codes = validateApplicationInput(
      { oidcConfiguration: { clientType: 'confidential', redirectUris, backChannelLogoutUrl: ' ' } },
      { allowLoopbackBackChannelLogout: false },
    ).map((problem) => problem.code);
    expect(codes.includes('oidcBackChannelLogoutUrlRequired')).toBe(!optional);
  });
});
