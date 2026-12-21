import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createCeaApi } from './cea-api.js';

// The owner-scoped API client against a stand-in CEA API that answers every
// request with a fixed HTTP status and body, and an owner session that
// records refreshes and deletions of the credential.

let api: Server | undefined;
afterEach(async () => {
  await new Promise((resolve) => api?.close(resolve));
  api = undefined;
});

async function ceaAnswering(status: number, body: unknown): Promise<string> {
  api = createServer((_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => api?.listen(0, '127.0.0.1', resolve));
  const address = api.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return `http://127.0.0.1:${address.port}/graphql`;
}

function session(apiUrl: string) {
  const events: string[] = [];
  return {
    events,
    async access(rejectedAccessToken?: string) {
      events.push(rejectedAccessToken === undefined ? 'access' : 'refresh');
      return { accessToken: 'token', apiUrl };
    },
    async forget() { events.push('forget'); },
  };
}

describe('CEA API requests', () => {
  it('says that the account is inactive and keeps the sign-in when CEA rejects a deactivated account', async () => {
    const owner = session(await ceaAnswering(401, { error: 'inactiveAccount' }));

    const request = createCeaApi(owner).request('{ viewer { identity { accountId } } }');

    await expect(request).rejects.toMatchObject({ code: 'inactiveAccount', message: expect.stringMatching(/inactive/) });
    expect(owner.events).toEqual(['access']);
  });

  it('refreshes a rejected token once and asks for a new sign-in when CEA rejects it again', async () => {
    const owner = session(await ceaAnswering(401, { error: 'invalidToken' }));

    const request = createCeaApi(owner).request('{ viewer { identity { accountId } } }');

    await expect(request).rejects.toMatchObject({ code: 'signInRequired' });
    expect(owner.events).toEqual(['access', 'refresh', 'forget']);
  });
});
