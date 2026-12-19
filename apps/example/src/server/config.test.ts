import { describe, expect, it } from 'vitest';
import { readExampleConfig } from './config.js';

const credentials = { CEA_EXAMPLE_CLIENT_ID: 'app-reference-demo', CEA_EXAMPLE_CLIENT_SECRET: 'secret' };

describe('reference application configuration', () => {
  it('defaults to the local environment', () => {
    expect(readExampleConfig(credentials)).toEqual({
      issuer: 'http://localhost:58080/realms/cea',
      clientId: 'app-reference-demo',
      clientSecret: 'secret',
      publicOrigin: 'http://localhost:4100',
      port: 4100,
      clockToleranceSeconds: 30,
      signInLifetimeSeconds: 600,
    });
  });

  it('follows CEA_KEYCLOAK_PORT and CEA_EXAMPLE_PORT for the default issuer and origin', () => {
    const config = readExampleConfig({ ...credentials, CEA_KEYCLOAK_PORT: '50002', CEA_EXAMPLE_PORT: '4200' });
    expect(config).toMatchObject({
      issuer: 'http://localhost:50002/realms/cea', publicOrigin: 'http://localhost:4200', port: 4200,
    });
  });

  it('takes origin, port, issuer, clock tolerance and sign-in lifetime from the environment', () => {
    const config = readExampleConfig({
      ...credentials,
      CEA_EXAMPLE_ISSUER: 'https://login.example.test/realms/cea',
      CEA_EXAMPLE_PUBLIC_ORIGIN: 'https://reference.example.test',
      CEA_EXAMPLE_PORT: '8080',
      CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS: '5',
      CEA_EXAMPLE_SIGN_IN_LIFETIME_SECONDS: '10',
    });
    expect(config).toMatchObject({
      issuer: 'https://login.example.test/realms/cea',
      publicOrigin: 'https://reference.example.test',
      port: 8080,
      clockToleranceSeconds: 5,
      signInLifetimeSeconds: 10,
    });
  });

  it('names missing credentials', () => {
    expect(() => readExampleConfig({})).toThrow(/Missing CEA_EXAMPLE_CLIENT_ID and CEA_EXAMPLE_CLIENT_SECRET/);
  });

  it.each([
    ['CEA_EXAMPLE_ISSUER', 'http://login.example.test/realms/cea', /CEA_EXAMPLE_ISSUER must use https/],
    ['CEA_EXAMPLE_ISSUER', 'not a url', /CEA_EXAMPLE_ISSUER must be an absolute URL/],
    ['CEA_EXAMPLE_PUBLIC_ORIGIN', 'http://reference.example.test', /CEA_EXAMPLE_PUBLIC_ORIGIN must use https/],
    ['CEA_EXAMPLE_PUBLIC_ORIGIN', 'https://reference.example.test/app', /CEA_EXAMPLE_PUBLIC_ORIGIN must be an origin/],
    ['CEA_EXAMPLE_PUBLIC_ORIGIN', 'reference.example.test', /CEA_EXAMPLE_PUBLIC_ORIGIN must be an origin/],
    ['CEA_EXAMPLE_PORT', '0', /CEA_EXAMPLE_PORT must be an integer from 1 to 65535/],
    ['CEA_EXAMPLE_PORT', '80a', /CEA_EXAMPLE_PORT must be an integer from 1 to 65535/],
    ['CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS', '-1', /CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS must be an integer from 0 to 300/],
    ['CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS', '301', /CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS must be an integer from 0 to 300/],
    ['CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS', '1.5', /CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS must be an integer from 0 to 300/],
    ['CEA_EXAMPLE_SIGN_IN_LIFETIME_SECONDS', '0', /CEA_EXAMPLE_SIGN_IN_LIFETIME_SECONDS must be an integer from 1 to 3600/],
    ['CEA_EXAMPLE_SIGN_IN_LIFETIME_SECONDS', '3601', /CEA_EXAMPLE_SIGN_IN_LIFETIME_SECONDS must be an integer from 1 to 3600/],
  ])('rejects %s=%s', (name, value, message) => {
    expect(() => readExampleConfig({ ...credentials, [name]: value })).toThrow(message);
  });

  it('accepts http only on a loopback origin', () => {
    expect(readExampleConfig({ ...credentials, CEA_EXAMPLE_PUBLIC_ORIGIN: 'http://127.0.0.1:4100' }).publicOrigin)
      .toBe('http://127.0.0.1:4100');
  });
});
