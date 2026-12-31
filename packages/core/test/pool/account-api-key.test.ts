/**
 * Accounts that authenticate with a Kiro API key.
 *
 * What is pinned here: the key is the bearer and is never refreshed (the branch sits before
 * every expiry test, see `apiKeyOf`), the conversation request carries `tokentype: API_KEY`
 * while no other credential does, the key is never echoed back by the admin API, and one key
 * cannot become two accounts.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiKeyOf, type KiroCredentials } from '../../src/kiro/model/credentials.js';
import type { UsageLimitsResponse } from '../../src/kiro/model/usage-limits.js';
import { KiroProvider } from '../../src/kiro/provider.js';
import * as tokenManager from '../../src/kiro/token-manager.js';
import { SingleTokenManager } from '../../src/kiro/token-manager.js';
import type { Config } from '../../src/model/config.js';
import { AccountPool } from '../../src/pool/account-pool.js';
import { AccountStore } from '../../src/pool/account-store.js';
import type { DeviceLoginManager } from '../../src/pool/device-login.js';
import type { EgressRegistry } from '../../src/pool/egress-registry.js';
import { parseImport } from '../../src/pool/import-credentials.js';
import { registerAdminRoutes } from '../../src/routes/admin.js';

const config = { region: 'us-east-1', apiKey: 'test', upstreamMaxSockets: 4 } as Config;
const ADMIN_KEY = 'admin';
const KEY = 'kiro-api-key-under-test';

function apiKeyCredentials(key = KEY): KiroCredentials {
  return { authMethod: 'api-key', kiroApiKey: key, region: 'us-east-1', profileArn: 'arn-test' };
}

function oidcCredentials(): KiroCredentials {
  return {
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: '2099-01-01T00:00:00.000Z',
    clientId: 'client',
    clientSecret: 'secret',
    profileArn: 'arn-test',
  };
}

function usage(): UsageLimitsResponse {
  return {
    usageBreakdownList: [
      {
        currentUsage: 1,
        currentUsageWithPrecision: 1,
        bonuses: [],
        usageLimit: 1000,
        usageLimitWithPrecision: 1000,
      },
    ],
    userInfo: { email: 'key@example.com' },
  };
}

let dir: string;
let file: string;
let store: AccountStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro2api-apikey-'));
  file = path.join(dir, 'accounts.json');
  store = new AccountStore(file);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('apiKeyOf: the discriminator of an API-key credential', () => {
  it('answers the key only for an api-key credential with a non-empty key', () => {
    expect(apiKeyOf(apiKeyCredentials())).toBe(KEY);
    expect(apiKeyOf(oidcCredentials())).toBeUndefined();
    expect(apiKeyOf({ authMethod: 'api-key' })).toBeUndefined();
    expect(apiKeyOf({ authMethod: 'api-key', kiroApiKey: '' })).toBeUndefined();
    // A bare key without the method is not one: `authMethod` decides, as the store writes it.
    expect(apiKeyOf({ kiroApiKey: KEY })).toBeUndefined();
  });
});

describe('SingleTokenManager with an API key', () => {
  it('hands out the key as the bearer without refreshing, although there is no expiresAt', async () => {
    const refresh = vi.spyOn(tokenManager, 'refreshToken');
    const manager = new SingleTokenManager(config, apiKeyCredentials(), {
      save: () => undefined,
      reload: () => undefined,
    });
    const ctx = await manager.acquireContext();
    expect(ctx.token).toBe(KEY);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('does nothing on a forced refresh, so a 401 cannot cool the account down', async () => {
    const refresh = vi.spyOn(tokenManager, 'refreshToken');
    const manager = new SingleTokenManager(config, apiKeyCredentials(), {
      save: () => undefined,
      reload: () => undefined,
    });
    await manager.forceRefreshToken();
    expect(refresh).not.toHaveBeenCalled();
    expect((await manager.acquireContext()).token).toBe(KEY);
  });
});

describe('the conversation request of an API-key account', () => {
  function makeProvider(credentials: KiroCredentials) {
    const source = {
      config: () => config,
      acquireContext: async () => ({ credentials, token: apiKeyOf(credentials) ?? 'tok' }),
      forceRefreshToken: async () => undefined,
      failoverCapacity: () => 1,
      reportOutcome: () => {},
    } as unknown as SingleTokenManager;
    const provider = new KiroProvider(source);
    const sent: Array<Record<string, string | false>> = [];
    const client = (provider as unknown as { client: { post: unknown } }).client;
    client.post = vi.fn(
      async (_url: string, _body: string, cfg: { headers: Record<string, string> }) => {
        sent.push({ ...cfg.headers });
        return { status: 200, headers: {}, data: Buffer.from('') };
      },
    );
    return { provider, sent };
  }

  it('carries tokentype: API_KEY with the key as the bearer', async () => {
    const { provider, sent } = makeProvider(apiKeyCredentials());
    await provider.callApi(JSON.stringify({ conversationState: {} }));
    expect(sent[0].tokentype).toBe('API_KEY');
    expect(sent[0].Authorization).toBe(`Bearer ${KEY}`);
  });

  it('carries it on InvokeMCP too', async () => {
    const { provider, sent } = makeProvider(apiKeyCredentials());
    await provider.callMcp(JSON.stringify({ jsonrpc: '2.0', method: 'tools/call' }));
    expect(sent[0].tokentype).toBe('API_KEY');
  });

  it('is the only credential kind that carries it', async () => {
    const { provider, sent } = makeProvider(oidcCredentials());
    await provider.callApi(JSON.stringify({ conversationState: {} }));
    await provider.callMcp(JSON.stringify({ jsonrpc: '2.0', method: 'tools/call' }));
    expect(sent.map((h) => h.tokentype)).toEqual([undefined, undefined]);
  });
});

describe('parseImport reads a pasted API key', () => {
  it('accepts kiroApiKey / apiKey / kiro_api_key with no refresh token or registration', () => {
    for (const text of [
      JSON.stringify({ kiroApiKey: KEY }),
      JSON.stringify({ apiKey: KEY }),
      JSON.stringify({ kiro_api_key: KEY }),
    ]) {
      const parsed = parseImport(text, 'keyed');
      expect(parsed.errors).toEqual([]);
      expect(parsed.accounts).toHaveLength(1);
      expect(parsed.accounts[0].source).toBe('api-key');
      expect(parsed.accounts[0].credentials).toMatchObject({
        authMethod: 'api-key',
        kiroApiKey: KEY,
      });
    }
  });

  it('still reads an OIDC credential pasted next to one', () => {
    const parsed = parseImport(
      `${JSON.stringify({ kiroApiKey: KEY })}\n${JSON.stringify({
        refreshToken: 'r',
        clientId: 'c',
        clientSecret: 's',
      })}`,
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.accounts.map((a) => a.source)).toEqual(['api-key', 'import']);
  });
});

describe('admin API: POST /accounts/api-key', () => {
  let app: FastifyInstance;
  let pool: AccountPool;

  beforeEach(async () => {
    pool = new AccountPool(config, store);
    app = Fastify({ logger: false });
    await app.register(
      async (instance) =>
        registerAdminRoutes(instance, {
          adminKey: ADMIN_KEY,
          apiKey: 'client',
          pool,
          logins: {} as DeviceLoginManager,
          egress: {} as EgressRegistry,
        }),
      { prefix: '/admin' },
    );
    await app.ready();
    vi.spyOn(SingleTokenManager.prototype, 'getUsageLimits').mockResolvedValue(usage());
    vi.spyOn(SingleTokenManager.prototype, 'listAvailableModels').mockResolvedValue([]);
  });
  afterEach(async () => {
    await app.close();
  });

  function add(body: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/admin/api/accounts/api-key',
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
      payload: body,
    });
  }

  it('adds a verified account and never echoes the key back', async () => {
    const r = await add({ key: KEY, name: 'keyed' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ verified: true });
    expect(r.body).not.toContain(KEY);

    const [view] = pool.list();
    expect(view.source).toBe('api-key');
    expect(view.hasRefreshToken).toBe(false);
    expect(JSON.stringify(view)).not.toContain(KEY);

    const listed = await app.inject({
      method: 'GET',
      url: '/admin/api/accounts',
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(listed.body).not.toContain(KEY);
  });

  it('refuses a key the pool already holds', async () => {
    expect((await add({ key: KEY })).statusCode).toBe(200);
    const again = await add({ key: KEY, name: 'second' });
    expect(again.statusCode).toBe(400);
    expect(again.json().error).toMatch(/already exists/);
    expect(again.body).not.toContain(KEY);
    expect(pool.list()).toHaveLength(1);
  });

  it('answers 400 without a key', async () => {
    expect((await add({})).statusCode).toBe(400);
    expect((await add({ key: '   ' })).statusCode).toBe(400);
  });
});
