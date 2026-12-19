import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { removeDirectories, startMcpServer, type McpSession } from './testing/harness.js';

// Arguments that violate a tool's input schema are rejected before the tool
// runs, so these checks need no CEA and no sign-in.

let mcp: McpSession;

beforeAll(async () => { mcp = await startMcpServer(); });
afterAll(async () => {
  await mcp.close();
  removeDirectories();
});

const confidential = {
  clientType: 'confidential',
  redirectUris: ['https://app.example.com/auth/callback'],
  backChannelLogoutUrl: 'https://app.example.com/auth/backchannel-logout',
};

const conformanceConfiguration = {
  clientType: 'confidential',
  startCommand: 'npm start',
  baseUrl: 'http://localhost:3000',
  paths: { readiness: '/health', signIn: '/auth/sign-in', callback: '/auth/callback', protectedResource: '/me', backChannelLogout: '/auth/backchannel-logout' },
};

describe('argument validation', () => {
  it('names a missing argument in a structured validationFailed error', async () => {
    const result = await mcp.call('submit_application', { applicationId: 'example-app', oidcConfiguration: confidential });

    expect(result).toMatchObject({
      isError: true,
      structured: {
        error: {
          code: 'validationFailed',
          message: expect.any(String),
          problems: [expect.objectContaining({ field: 'name', code: 'argumentMissing', message: expect.any(String) })],
        },
      },
    });
  });

  it('names an out-of-range value with its full path in a structured validationFailed error', async () => {
    const result = await mcp.call('run_conformance_test', { configuration: { ...conformanceConfiguration, signInLifetimeSeconds: 0 } });

    expect(result).toMatchObject({
      isError: true,
      structured: {
        error: {
          code: 'validationFailed',
          problems: [expect.objectContaining({ field: 'configuration.signInLifetimeSeconds', code: 'argumentInvalid' })],
        },
      },
    });
  });

  it('reports every offending argument at once, with array positions', async () => {
    const result = await mcp.call('validate_oidc_configuration', {
      name: 7,
      oidcConfiguration: { clientType: 'other', redirectUris: ['https://app.example.com/callback', 3] },
    });

    expect(result.isError).toBe(true);
    expect((result.structured['error'] as { problems: unknown[] }).problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'name', code: 'argumentInvalid' }),
      expect.objectContaining({ field: 'oidcConfiguration.clientType', code: 'argumentInvalid' }),
      expect.objectContaining({ field: 'oidcConfiguration.redirectUris[1]', code: 'argumentInvalid' }),
    ]));
  });

  it('answers a mistyped argument of every tool that takes arguments with validationFailed', async () => {
    const { tools } = await mcp.client.listTools();
    const withArguments = tools.filter((tool) => Object.keys(tool.inputSchema.properties ?? {}).length > 0);
    expect(withArguments.length).toBeGreaterThanOrEqual(7);

    for (const tool of withArguments) {
      const argument = Object.keys(tool.inputSchema.properties ?? {})[0] as string;
      const result = await mcp.call(tool.name, { [argument]: 12345 });
      expect({ tool: tool.name, ...result.structured }).toMatchObject({
        tool: tool.name,
        error: { code: 'validationFailed', problems: expect.arrayContaining([expect.objectContaining({ field: argument })]) },
      });
      expect(result.isError).toBe(true);
    }
  });
});
