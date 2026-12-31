import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import axios from 'axios';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KiroCredentials } from '../../src/kiro/model/credentials.js';
import { SingleTokenManager } from '../../src/kiro/token-manager.js';
import type { Config } from '../../src/model/config.js';
import { AccountPool } from '../../src/pool/account-pool.js';
import { AccountStore } from '../../src/pool/account-store.js';
import { DeviceLoginManager } from '../../src/pool/device-login.js';
import type { EgressRegistry } from '../../src/pool/egress-registry.js';
import { registerAdminRoutes } from '../../src/routes/admin.js';

const config = { region: 'us-east-1', apiKey: 'test' } as Config;
const ADMIN_KEY = 'admin';
const REFRESH = 'refresh-token-under-test';

function credentials(refreshToken = REFRESH): KiroCredentials {
  return {
    accessToken: 'access',
    expiresAt: '2099-01-01T00:00:00.000Z',
    refreshToken,
    clientId: 'client',
    clientSecret: 'secret',
  };
}

let dir: string;
let file: string;
let store: AccountStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro2api-dedupe-'));
  file = path.join(dir, 'accounts.json');
  store = new AccountStore(file);
  // Nothing goes upstream: the token is taken as valid and the quota query is skipped.
  vi.spyOn(SingleTokenManager.prototype, 'acquireContext').mockImplementation(async function (
    this: SingleTokenManager,
  ) {
    return { credentials: this.credentials(), token: 'token' };
  });
  vi.spyOn(AccountPool.prototype, 'refreshAccount').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A kiro-cli style SQLite store in the temp dir holding `refreshToken` (or a corrupt token row). */
function fakeKiroCliDb(refreshToken: string | 'corrupt'): string {
  const dbPath = path.join(dir, 'kiro-cli.sqlite3');
  const db = new Database(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS auth_kv (key TEXT PRIMARY KEY, value TEXT)');
    const value =
      refreshToken === 'corrupt'
        ? '{not json'
        : JSON.stringify({ access_token: 'a', refresh_token: refreshToken, region: 'us-east-1' });
    db.prepare('INSERT OR REPLACE INTO auth_kv (key, value) VALUES (?, ?)').run(
      'kirocli:odic:token',
      value,
    );
  } finally {
    db.close();
  }
  return dbPath;
}

/** Accounts in the file on disk, read back by a fresh store. */
function savedNames(): string[] {
  const reread = new AccountStore(file);
  reread.load();
  return reread.list().map((a) => a.name);
}

describe('AccountPool.addAccount: a refresh token already in the pool', () => {
  it('is refused, naming the account that holds it, and nothing is added', async () => {
    const pool = new AccountPool(config, store);
    const first = await pool.addAccount({
      name: 'first',
      source: 'import',
      credentials: credentials(),
    });
    expect(first.verified).toBe(true);

    const again = await pool.addAccount({
      name: 'second',
      source: 'import',
      credentials: credentials(),
    });
    expect(again).toEqual({
      id: first.id,
      verified: false,
      duplicate: true,
      error: expect.stringMatching(/already exists in account "first"/),
    });
    expect(again.error).not.toContain(REFRESH);
    expect(pool.list().map((a) => a.name)).toEqual(['first']);
    expect(savedNames()).toEqual(['first']);
  });

  it('is refused when the holder is disabled', async () => {
    const pool = new AccountPool(config, store);
    const { id } = await pool.addAccount({
      name: 'off',
      source: 'import',
      credentials: credentials(),
    });
    pool.update(id, { enabled: false });
    const again = await pool.addAccount({ source: 'import', credentials: credentials() });
    expect(again.error).toMatch(/already exists in account "off"/);
    expect(pool.list()).toHaveLength(1);
  });

  it('is refused when the kiro-cli account holds it', async () => {
    const pool = new AccountPool(config, store, {
      credentials: credentials('cli-refresh'),
      source: { dbPath: path.join(dir, 'absent.sqlite3'), extraFields: {} },
    });
    const again = await pool.addAccount({
      source: 'import',
      credentials: credentials('cli-refresh'),
    });
    expect(again.error).toMatch(/already exists in account "kiro-cli \(SQLite\)"/);
    expect(pool.list()).toHaveLength(1);
  });

  it('is refused when kiro-cli has since written that token to SQLite', async () => {
    const dbPath = fakeKiroCliDb('cli-old');
    const pool = new AccountPool(config, store, {
      credentials: credentials('cli-old'),
      source: { dbPath, extraFields: {} },
    });
    fakeKiroCliDb('cli-new'); // kiro-cli refreshed on its own; the pool still holds cli-old
    const again = await pool.addAccount({ source: 'import', credentials: credentials('cli-new') });
    expect(again).toMatchObject({ duplicate: true, id: 'kiro-cli' });
    expect(again.error).toMatch(/already exists in account "kiro-cli \(SQLite\)"/);
    expect(pool.list()).toHaveLength(1);
  });

  it('adds the account when the kiro-cli SQLite store cannot be read', async () => {
    const pool = new AccountPool(config, store, {
      credentials: credentials('cli-old'),
      source: { dbPath: fakeKiroCliDb('corrupt'), extraFields: {} },
    });
    const added = await pool.addAccount({ source: 'import', credentials: credentials('other') });
    expect(added.verified).toBe(true);
    expect(pool.list()).toHaveLength(2);
  });

  it('two imports of one token at the same time add one account', async () => {
    const pool = new AccountPool(config, store);
    const results = await Promise.all([
      pool.addAccount({ name: 'x', source: 'import', credentials: credentials() }),
      pool.addAccount({ name: 'y', source: 'import', credentials: credentials() }),
    ]);
    expect(results.map((r) => r.duplicate === true)).toEqual([false, true]);
    expect(pool.list().map((a) => a.name)).toEqual(['x']);
  });

  it('a different refresh token is still added', async () => {
    const pool = new AccountPool(config, store);
    await pool.addAccount({ name: 'a', source: 'import', credentials: credentials('ra') });
    const b = await pool.addAccount({
      name: 'b',
      source: 'import',
      credentials: credentials('rb'),
    });
    expect(b.verified).toBe(true);
    expect(pool.list().map((a) => a.name)).toEqual(['a', 'b']);
  });
});

describe('POST /admin/api/accounts/import: the same credential twice', () => {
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
  });
  afterEach(async () => {
    await app.close();
  });

  function importText(text: string, name?: string) {
    return app.inject({
      method: 'POST',
      url: '/admin/api/accounts/import',
      headers: { authorization: `Bearer ${ADMIN_KEY}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ text, name }),
    });
  }

  it('the second import counts it as already there, not as imported', async () => {
    const text = JSON.stringify(credentials());
    const first = (await importText(text, 'first')).json();
    const res = await importText(text, 'second');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      results: [],
      duplicates: [{ id: first.results[0].id, name: 'first' }],
      errors: [],
    });
    expect(res.body).not.toContain(REFRESH);
    expect(pool.list().map((a) => a.name)).toEqual(['first']);
    expect(savedNames()).toEqual(['first']);
    expect(first).toEqual({
      results: [{ id: expect.any(String), verified: true }],
      duplicates: [],
      errors: [],
    });
  });

  it('two entries of one paste with the same token add one account', async () => {
    const text = JSON.stringify([
      { ...credentials(), name: 'one' },
      { ...credentials(), name: 'two' },
    ]);
    const body = (await importText(text)).json();
    expect(body.results).toEqual([{ id: expect.any(String), verified: true }]);
    expect(body.duplicates).toEqual([{ id: body.results[0].id, name: 'one' }]);
    expect(pool.list().map((a) => a.name)).toEqual(['one']);
  });
});

describe('device login that yields a refresh token already in the pool', () => {
  it('fails as already there, not as an added account', async () => {
    const pool = new AccountPool(config, store);
    await pool.addAccount({ name: 'first', source: 'import', credentials: credentials() });
    // The OIDC endpoints, answered locally; CreateToken hands back the token 'first' holds.
    vi.spyOn(axios, 'post').mockImplementation(async (url: string) => {
      const data = url.endsWith('/client/register')
        ? { clientId: 'cid', clientSecret: 'csec' }
        : url.endsWith('/device_authorization')
          ? {
              deviceCode: 'dc',
              userCode: 'UC',
              verificationUri: 'https://device.example/',
              expiresIn: 600,
              interval: 1,
            }
          : { accessToken: 'new-access', refreshToken: REFRESH, expiresIn: 3600 };
      return { status: 200, data, headers: {} } as never;
    });
    vi.useFakeTimers();
    const logins = new DeviceLoginManager(pool);
    const { id } = await logins.start({});
    await vi.advanceTimersByTimeAsync(1_000); // the first CreateToken poll
    await vi.waitFor(() => expect(logins.get(id)?.status).not.toBe('pending'));

    const session = logins.get(id);
    expect(session).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/already exists in account "first"/),
    });
    expect(session?.accountId).toBeUndefined();
    expect(session?.error).not.toMatch(/account added/);
    expect(pool.list().map((a) => a.name)).toEqual(['first']);
  });
});
