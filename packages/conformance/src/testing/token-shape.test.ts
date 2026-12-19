import { describe, expect, it } from 'vitest';
import { generateSigningKey, signJwt } from '../signing.js';
import { jwtShape, shapeDifferences, tokenAnswerShape, valueShape } from './token-shape.js';

// The comparison behind the test-issuer drift guard (drift-guard.keycloak.test.ts).

const key = generateSigningKey();
const claims = { iss: 'https://issuer.test', aud: ['app-a', 'account'], typ: 'Bearer', exp: 2, realm_access: { roles: ['r'] } };

describe('token shape', () => {
  it('keeps names and JSON types, and the values naming the token kind', () => {
    expect(jwtShape(signJwt(claims, key))).toEqual({
      header: { alg: '= "RS256"', typ: '= "JWT"', kid: 'string' },
      claims: { iss: 'string', aud: 'array', typ: '= "Bearer"', exp: 'number', realm_access: { roles: 'array' } },
    });
    expect(jwtShape('not-a-jwt')).toBe('opaque');
    expect(valueShape({ a: null, b: true })).toEqual({ a: 'null', b: 'boolean' });
  });

  it('agrees for tokens that differ only in values', () => {
    const other = signJwt({ ...claims, iss: 'https://other.test', aud: ['app-b'], exp: 99, realm_access: { roles: [] } }, generateSigningKey());
    expect(shapeDifferences(jwtShape(signJwt(claims, key)), jwtShape(other))).toEqual([]);
  });

  it('reports a missing claim, an unexpected claim, a changed type and a changed token kind', () => {
    const { aud: _aud, ...withoutAudience } = claims;
    const changed = signJwt({ ...withoutAudience, exp: '2', typ: 'ID', nonce: 'n' }, key, { type: 'logout+jwt' });
    expect(shapeDifferences(jwtShape(signJwt(claims, key)), jwtShape(changed))).toEqual([
      'header.typ: expected = "JWT", got = "logout+jwt"',
      'claims.aud: expected array, got nothing',
      'claims.typ: expected = "Bearer", got = "ID"',
      'claims.exp: expected number, got string',
      'claims.nonce: expected nothing, got string',
    ]);
  });

  it('reports a JWT replaced by an opaque token and a changed token answer', () => {
    const reference = tokenAnswerShape({ status: 200, body: { refresh_token: signJwt(claims, key), token_type: 'Bearer' } });
    expect(shapeDifferences(reference, tokenAnswerShape({ status: 200, body: { refresh_token: 'opaque-value', token_type: 'Bearer' } })))
      .toEqual(['refresh_token: expected { header, claims }, got opaque']);
    expect(shapeDifferences(
      tokenAnswerShape({ status: 400, body: { error: 'invalid_grant', error_description: 'Stale token' } }),
      tokenAnswerShape({ status: 400, body: { error: 'invalid_grant', error_description: 'Invalid refresh token' } }),
    )).toEqual(['error_description: expected = "Stale token", got = "Invalid refresh token"']);
  });
});
