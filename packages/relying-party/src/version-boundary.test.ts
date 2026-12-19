import { describe, expect, it } from 'vitest';
import { logoutEndsSession } from './index.js';
import type { LogoutTarget, SessionIdentity } from './index.js';

const identity = (overrides: Partial<SessionIdentity> = {}): SessionIdentity => ({
  subject: 'subject-1', sessionId: 'sid-1', versions: { access: 4, availability: 2, account: 7 }, ...overrides,
});
const target = (overrides: Partial<LogoutTarget> = {}): LogoutTarget => ({
  tokenId: 'jti-1', retainUntil: 0, sessionId: 'sid-1', subject: 'subject-1', boundaries: {}, ...overrides,
});

describe('logoutEndsSession (CEA-LOGOUT-03, CEA-LOGOUT-04)', () => {
  it('ends every session of the addressed sid when the token carries no boundary', () => {
    expect(logoutEndsSession(target(), identity())).toBe(true);
  });

  it('addresses by sid and ignores sub when sid is present', () => {
    expect(logoutEndsSession(target({ sessionId: 'sid-2' }), identity())).toBe(false);
    expect(logoutEndsSession(target({ subject: 'subject-2' }), identity())).toBe(true);
  });

  it('addresses by sub when the token has no sid', () => {
    const bySubject = { tokenId: 'jti', retainUntil: 0, subject: 'subject-1', boundaries: {} };
    expect(logoutEndsSession(bySubject, identity())).toBe(true);
    expect(logoutEndsSession({ ...bySubject, subject: 'subject-2' }, identity())).toBe(false);
    expect(logoutEndsSession(bySubject, { subject: 'subject-1', versions: {} })).toBe(true);
  });

  it.each(['access', 'availability', 'account'] as const)('ends a session whose %s version is below the boundary and keeps one at or above it', (kind) => {
    const session = identity({ versions: { [kind]: 5 } });
    expect(logoutEndsSession(target({ boundaries: { [kind]: 6 } }), session)).toBe(true);
    expect(logoutEndsSession(target({ boundaries: { [kind]: 5 } }), session)).toBe(false);
    expect(logoutEndsSession(target({ boundaries: { [kind]: 4 } }), session)).toBe(false);
  });

  it('ends a session whose version for a supplied boundary is missing', () => {
    expect(logoutEndsSession(target({ boundaries: { access: 1 } }), identity({ versions: {} }))).toBe(true);
  });

  it('requires every supplied boundary to find an older or missing version', () => {
    // access 4 < 5, but account 7 is not below 3.
    expect(logoutEndsSession(target({ boundaries: { access: 5, account: 3 } }), identity())).toBe(false);
    expect(logoutEndsSession(target({ boundaries: { access: 5, account: 8 } }), identity())).toBe(true);
  });
});
