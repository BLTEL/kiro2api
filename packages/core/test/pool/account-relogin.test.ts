/**
 * Re-credentialling an account that already exists (`AccountPool.replaceCredentials`,
 * `POST /accounts/:id/relogin`, `PUT /accounts/:id/credentials`).
 *
 * What is pinned here: the account keeps its identity (id, name, egress, stats, audit) and
 * comes back enabled, a credential that cannot be proved changes nothing at all, and a
 * credential that belongs to someone else is refused rather than silently merged.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KiroCredentials } from '../../src/kiro/model/credentials.js';
import type { UsageLimitsResponse } from '../../src/kiro/model/usage-limits.js';
import { RefreshTokenInvalidError, SingleTokenManager } from '../../src/kiro/token-manager.js';
import type { Config } from '../../src/model/config.js';
import { AccountPool, CredentialRefusedError } from '../../src/pool/account-pool.js';
import { AccountStore, emptyStats, type StoredAccount } from '../../src/pool/account-store.js';
import { DeviceLoginManager } from '../../src/pool/device-login.js';
import type { EgressRegistry } from '../../src/pool/egress-registry.js';
import { registerAdminRoutes } from '../../src/routes/admin.js';

const config = { region: 'us-east-1', apiKey: 'test' } as Config;
const ADMIN_KEY = 'admin';

function credentials(refreshToken: string): KiroCredentials {
  return {
    accessToken: `access-${refreshToken}`,
    expiresAt: '2099-01-01T00:00:00.000Z',
    refreshToken,
    clientId: 'client',
    clientSecret: 'secret',
    profileArn: 'arn-test',
    region: 'us-east-1',
  };
}

function usage(email: string | null, used = 10): UsageLimitsResponse {
  return {
    usageBreakdownList: [
      {
        currentUsage: used,
        currentUsageWithPrecision: used,
        bonuses: [],
        usageLimit: 1000,
        usageLimitWithPrecision: 1000,
      },
    ],
    userInfo: { email },
    subscriptionInfo: { subscriptionTitle: 'KIRO POWER' },
  };
}

/** A stored account as it looks after a while in the pool: used, named, with an email. */
function stored(id: string, over: Partial<StoredAccount> = {}): StoredAccount {
  return {
    id,
    name: 'alice',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    source: 'builder-id',
    credentials: credentials('old-refresh'),
    email: 'alice@example.com',
    egress: 'direct',
    stats: { ...emptyStats(), requests: 7, failures: 2, credits: 42 },
    ...over,
  };
}

let dir: string;
let file: string;
let store: AccountStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro2api-relogin-'));
  file = path.join(dir, 'accounts.json');
  store = new AccountStore(file);
  vi.spyOn(SingleTokenManager.prototype, 'listAvailableModels').mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The account as a fresh reader of accounts.json sees it. */
function reread(id: string): StoredAccount | undefined {
  const fresh = new AccountStore(file);
  fresh.load();
  return fresh.list().find((a) => a.id === id);
}

/** Accept every token; answer `email` to every quota query. */
function upstreamOk(email: string | null): void {
  vi.spyOn(SingleTokenManager.prototype, 'acquireContext').mockImplementation(async function (
    this: SingleTokenManager,
  ) {
    return { credentials: this.credentials(), token: 'token' };
  });
  vi.spyOn(SingleTokenManager.prototype, 'getUsageLimits').mockResolvedValue(usage(email));
}

describe('AccountPool.replaceCredentials', () => {
  it('keeps id, name, egress and stats, and re-enables a disabled account', async () => {
    store.add(
      stored('acc1', {
        enabled: false,
        disabledReason: 'refresh token rejected — log this account in again',
        egress: 'direct',
      }),
    );
    const pool = new AccountPool(config, store);
    upstreamOk('alice@example.com');

    const result = await pool.replaceCredentials('acc1', {
      credentials: credentials('new-refresh'),
    });

    expect(result.email).toBe('alice@example.com');
    const [view] = pool.list();
    expect(view.id).toBe('acc1');
    expect(view.name).toBe('alice');
    expect(view.enabled).toBe(true);
    expect(view.disabledReason).toBeUndefined();
    expect(view.egress).toBe('direct');
    expect(view.stats).toMatchObject({ requests: 7, failures: 2, credits: 42 });
    expect(reread('acc1')?.credentials.refreshToken).toBe('new-refresh');
  });

  it('leaves the old credential and the disabled state untouched when the refresh fails', async () => {
    store.add(stored('acc1', { enabled: false, disabledReason: 'refresh token rejected' }));
    const pool = new AccountPool(config, store);
    vi.spyOn(SingleTokenManager.prototype, 'acquireContext').mockRejectedValue(
      new RefreshTokenInvalidError('kiro-cli refreshToken invalidated (invalid_grant)'),
    );

    await expect(
      pool.replaceCredentials('acc1', { credentials: credentials('bad-refresh') }),
    ).rejects.toThrow(RefreshTokenInvalidError);

    const [view] = pool.list();
    expect(view.enabled).toBe(false);
    expect(view.disabledReason).toBe('refresh token rejected');
    expect(reread('acc1')?.credentials.refreshToken).toBe('old-refresh');
  });

  it('refuses a credential whose email is not this account\u2019s, changing nothing', async () => {
    store.add(stored('acc1'));
    const pool = new AccountPool(config, store);
    upstreamOk('bob@example.com');

    await expect(
      pool.replaceCredentials('acc1', { credentials: credentials('bobs-refresh') }),
    ).rejects.toThrow(CredentialRefusedError);

    expect(pool.list()[0].email).toBe('alice@example.com');
    expect(reread('acc1')?.credentials.refreshToken).toBe('old-refresh');
  });

  it('refuses a refresh token another account already holds', async () => {
    store.add(stored('acc1'));
    store.add(stored('acc2', { name: 'bob', email: undefined, credentials: credentials('held') }));
    const pool = new AccountPool(config, store);
    upstreamOk('alice@example.com');

    await expect(
      pool.replaceCredentials('acc1', { credentials: credentials('held') }),
    ).rejects.toThrow(/already exists in account "bob"/);
    expect(reread('acc1')?.credentials.refreshToken).toBe('old-refresh');
  });

  it('refuses the kiro-cli account', async () => {
    const pool = new AccountPool(config, store, {
      credentials: credentials('cli'),
      source: { dbPath: path.join(dir, 'absent.sqlite3'), extraFields: {} },
    });
    upstreamOk('alice@example.com');
    await expect(
      pool.replaceCredentials('kiro-cli', { credentials: credentials('new') }),
    ).rejects.toThrow(CredentialRefusedError);
  });

  it('accepts a credential for an account whose email is not known yet', async () => {
    store.add(stored('acc1', { email: undefined, name: 'account-acc1' }));
    const pool = new AccountPool(config, store);
    upstreamOk('carol@example.com');

    await pool.replaceCredentials('acc1', { credentials: credentials('new-refresh') });
    expect(pool.list()[0].email).toBe('carol@example.com');
  });
});

describe('admin API: relogin and pasted credentials', () => {
  let app: FastifyInstance;
  let pool: AccountPool;

  beforeEach(async () => {
    store.add(stored('acc1'));
    pool = new AccountPool(config, store);
    app = Fastify({ logger: false });
    await app.register(
      async (instance) =>
        registerAdminRoutes(instance, {
          adminKey: ADMIN_KEY,
          apiKey: 'client',
          pool,
          logins: new DeviceLoginManager(pool),
          egress: {} as EgressRegistry,
        }),
      { prefix: '/admin' },
    );
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  function put(id: string, text: string) {
    return app.inject({
      method: 'PUT',
      url: `/admin/api/accounts/${id}/credentials`,
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
      payload: { text },
    });
  }

  const pasted = JSON.stringify({
    refreshToken: 'pasted-refresh',
    clientId: 'client',
    clientSecret: 'secret',
  });

  it('PUT /accounts/:id/credentials replaces the credential of an existing account', async () => {
    upstreamOk('alice@example.com');
    const r = await put('acc1', pasted);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, email: 'alice@example.com' });
    expect(reread('acc1')?.credentials.refreshToken).toBe('pasted-refresh');
  });

  it('answers 400 and keeps the old credential when the email differs', async () => {
    upstreamOk('bob@example.com');
    const r = await put('acc1', pasted);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/different account/);
    expect(reread('acc1')?.credentials.refreshToken).toBe('old-refresh');
  });

  it('answers 502 when the upstream refuses the new credential', async () => {
    vi.spyOn(SingleTokenManager.prototype, 'acquireContext').mockRejectedValue(
      new Error('Refreshed token is still invalid or expired'),
    );
    const r = await put('acc1', pasted);
    expect(r.statusCode).toBe(502);
    expect(reread('acc1')?.credentials.refreshToken).toBe('old-refresh');
  });

  it('answers 404 for an unknown account and 400 for an unusable paste', async () => {
    expect((await put('nope', pasted)).statusCode).toBe(404);
    const empty = await put('acc1', '{"hello":1}');
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error).toMatch(/refreshToken/);
  });

  it('POST /accounts/:id/relogin starts a login bound to that account', async () => {
    const start = vi.spyOn(DeviceLoginManager.prototype, 'start').mockResolvedValue({
      id: 'sess',
      status: 'pending',
      startUrl: 'https://view.awsapps.com/start',
      region: 'us-east-1',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://device.sso.us-east-1.amazonaws.com/',
      expiresAt: '2099-01-01T00:00:00.000Z',
      relogin: true,
    });
    const r = await app.inject({
      method: 'POST',
      url: '/admin/api/accounts/acc1/relogin',
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
      payload: {},
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id: 'sess', relogin: true });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'acc1' }));
  });

  it('POST /accounts/:id/relogin answers 404 for an unknown account', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/admin/api/accounts/nope/relogin',
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
      payload: {},
    });
    expect(r.statusCode).toBe(404);
  });
});
