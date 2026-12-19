import { describe, expect, it } from 'vitest';
import { parseConformanceConfig } from './config.js';

const paths = {
  readiness: '/ready', signIn: '/login', callback: '/callback', protectedResource: '/me',
};
const confidential = {
  clientType: 'confidential', startCommand: 'npm start', baseUrl: 'http://localhost:3000',
  paths: { ...paths, backChannelLogout: '/backchannel-logout' },
};

describe('the conformance configuration', () => {
  it('names CEA_ISSUER, CEA_CLIENT_ID and CEA_CLIENT_SECRET unless the project names its own variables', () => {
    expect(parseConformanceConfig(confidential).environment)
      .toEqual({ issuer: 'CEA_ISSUER', clientId: 'CEA_CLIENT_ID', clientSecret: 'CEA_CLIENT_SECRET' });
    expect(parseConformanceConfig({ ...confidential, environment: { issuer: 'OIDC_ISSUER' } }).environment)
      .toEqual({ issuer: 'OIDC_ISSUER', clientId: 'CEA_CLIENT_ID', clientSecret: 'CEA_CLIENT_SECRET' });
  });

  it('takes the optional lifetime of a pending sign-in in seconds', () => {
    expect(parseConformanceConfig(confidential).signInLifetimeSeconds).toBeUndefined();
    expect(parseConformanceConfig({ ...confidential, signInLifetimeSeconds: 10 }).signInLifetimeSeconds).toBe(10);
  });

  it('no longer requires paths.signOut and ignores it in configurations that still carry it', () => {
    expect(parseConformanceConfig(confidential).paths).not.toHaveProperty('signOut');
    expect(parseConformanceConfig({ ...confidential, paths: { ...confidential.paths, signOut: '/logout' } }).paths)
      .toEqual(parseConformanceConfig(confidential).paths);
  });

  it('accepts unknown keys under paths, such as signOut of earlier versions (#291)', () => {
    expect(parseConformanceConfig({ ...confidential, paths: { ...confidential.paths, logout: '/logout' } }).paths)
      .toEqual(parseConformanceConfig(confidential).paths);
  });

  it('accepts a public client without back-channel logout path', () => {
    expect(parseConformanceConfig({ ...confidential, clientType: 'public', paths }).paths).toEqual(paths);
  });

  it.each([
    [{ ...confidential, paths }, 'paths.backChannelLogout is required for a confidential client.'],
    [{ ...confidential, clientType: 'public' }, 'paths.backChannelLogout is not allowed for a public client.'],
    [{ ...confidential, baseUrl: 'http://localhost:3000/app' }, 'baseUrl must be an http or https origin'],
    [{ ...confidential, paths: { ...confidential.paths, callback: 'callback' } }, 'paths.callback must be an absolute path'],
    [{ ...confidential, startCommand: '' }, 'startCommand must be a non-empty string.'],
    [{ ...confidential, environment: { secret: 'X' } }, 'environment.secret is unknown.'],
    [{ ...confidential, signInLifetimeSeconds: 0 }, 'signInLifetimeSeconds must be a positive whole number of seconds.'],
    [{ ...confidential, signInLifetimeSeconds: 1.5 }, 'signInLifetimeSeconds must be a positive whole number of seconds.'],
    [{ ...confidential, signInLifetimeSeconds: '10' }, 'signInLifetimeSeconds must be a positive whole number of seconds.'],
    [{ ...confidential, environment: { clientSecret: 'NOT A NAME' } }, 'environment.clientSecret must be an environment variable name.'],
    [{ ...confidential, signInLifeTimeSeconds: 10 }, 'signInLifeTimeSeconds is not a configuration key.'],
    [{ ...confidential, path: paths }, 'path is not a configuration key.'],
    [{ ...confidential, environment: { issuer: 'CEA_CLIENT_ID' } },
      'environment.issuer and environment.clientId name the same variable CEA_CLIENT_ID.'],
    [{ ...confidential, environment: { clientId: 'APP_ID', clientSecret: 'APP_ID' } },
      'environment.clientId and environment.clientSecret name the same variable APP_ID.'],
    [{ ...confidential, clientType: 'public', paths, environment: { issuer: 'X', clientId: 'X' } },
      'environment.issuer and environment.clientId name the same variable X.'],
  ])('rejects %j', (raw, message) => {
    expect(() => parseConformanceConfig(raw)).toThrow(message);
  });
});
