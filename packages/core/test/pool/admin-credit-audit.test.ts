import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageLimitsResponse } from '../../src/kiro/model/usage-limits.js';
import { SingleTokenManager } from '../../src/kiro/token-manager.js';
import type { Config } from '../../src/model/config.js';
import { AccountPool } from '../../src/pool/account-pool.js';
import { AccountStore, emptyStats, type StoredAccount } from '../../src/pool/account-store.js';
import type { DeviceLoginManager } from '../../src/pool/device-login.js';
import type { EgressRegistry } from '../../src/pool/egress-registry.js';
import type { RequestLogStore } from '../../src/request-log/store.js';
import { registerAdminRoutes } from '../../src/routes/admin.js';

const config = { region: 'us-east-1', apiKey: 'test' } as Config;
const ADMIN_KEY = 'admin';
const HOUR = 3_600_000;

function stored(id: string): StoredAccount {
  return {
    id,
    name: `name-${id}`,
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    source: 'import',
    credentials: {
      accessToken: `access-${id}`,
      refreshToken: `refresh-${id}`,
      expiresAt: '2099-01-01T00:00:00.000Z',
      clientId: `cid-${id}`,
      clientSecret: `secret-${id}`,
      region: 'us-east-1',
      profileArn: `arn-${id}`,
    },
    stats: emptyStats(),
  };
}

function usage(current: number, limit: number): UsageLimitsResponse {
  const reset = Math.floor(Date.now() / 1000) + 10 * 86_400;
  return {
    nextDateReset: reset,
    usageBreakdownList: [
      {
        currentUsage: current,
        currentUsageWithPrecision: current,
        usageLimit: limit,
        usageLimitWithPrecision: limit,
        bonuses: [],
      },
    ],
  };
}

/**
 * Stand-in for the SQLite request log (its own queries are covered in request-log/store.test.ts):
 * rows are (start time, credits), `creditsSince` sums the ones at or after the cutoff; `lost`
 * are (account, start time) of requests whose metering was lost.
 */
function fakeLog(
  rows: [ts: number, credits: number][],
  lost: [account: string, ts: number][] = [],
) {
  const cutoffs: number[] = [];
  const store = {
    creditsSince(since: number): number {
      cutoffs.push(since);
      return rows.filter(([ts]) => ts >= since).reduce((sum, [, c]) => sum + c, 0);
    },
    meteringLostSince(account: string, since: number): number {
      return lost.filter(([a, ts]) => a === account && ts >= since).length;
    },
  };
  return { store: store as unknown as RequestLogStore, cutoffs };
}

let dir: string;
let app: FastifyInstance | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro2api-admin-audit-'));
  vi.spyOn(SingleTokenManager.prototype, 'getUsageLimits').mockRejectedValue(
    new Error('no upstream in tests'),
  );
});

afterEach(async () => {
  vi.useRealTimers();
  await app?.close();
  app = undefined;
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function makePool(ids: string[]): AccountPool {
  const file = path.join(dir, 'accounts.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: ids.map(stored) }));
  const store = new AccountStore(file);
  store.load();
  return new AccountPool(config, store);
}

async function build(pool: AccountPool, log?: RequestLogStore): Promise<FastifyInstance> {
  app = Fastify({ logger: false });
  const deps = {
    adminKey: ADMIN_KEY,
    apiKey: 'client',
    pool,
    logins: {} as DeviceLoginManager,
    egress: {} as EgressRegistry,
    requestLog: log,
  };
  await app.register(async (instance) => registerAdminRoutes(instance, deps), {
    prefix: '/admin',
  });
  await app.ready();
  return app;
}

async function status(a: FastifyInstance) {
  const res = await a.inject({
    method: 'GET',
    url: '/admin/api/status',
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe('GET /admin/api/status: credit audit and credits left', () => {
  it('returns per account our count, the upstream usage, the gap and the mark', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const pool = makePool(['a', 'b']);
    const spy = vi.mocked(SingleTokenManager.prototype.getUsageLimits);
    spy.mockResolvedValue(usage(100, 1000));
    await pool.refreshQuota('a');
    pool.recordCredits('a', 50);
    spy.mockResolvedValue(usage(190, 1000));
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.now() + 10 * 60_000); // over-the-line queries count 10 min apart
      await pool.refreshQuota('a');
    }

    const s = await status(await build(pool, fakeLog([]).store));
    expect(s.credit.usedElsewhere).toBe(1);
    expect(s.credit.accounts).toEqual([
      {
        id: 'a',
        name: 'name-a',
        periodCredits: 50,
        upstreamUsed: 190,
        baseline: 100,
        gap: 40,
        strikes: 3,
        usedElsewhere: true,
        meteringLost: 0,
      },
      { id: 'b', name: 'name-b', periodCredits: 0, strikes: 0, usedElsewhere: false },
    ]);
  });

  it('counts the requests with lost metering of each account since its period started', async () => {
    const pool = makePool(['a', 'b']);
    vi.mocked(SingleTokenManager.prototype.getUsageLimits).mockResolvedValue(usage(100, 1000));
    const before = Date.now();
    await pool.refreshQuota('a'); // b never queried: its period has not started
    const log = fakeLog(
      [],
      [
        ['a', before - HOUR], // before the period started
        ['a', Date.now() + 1],
        ['a', Date.now() + 2],
        ['b', Date.now() + 1],
      ],
    );
    const s = await status(await build(pool, log.store));
    const byId = Object.fromEntries(
      s.credit.accounts.map((x: { id: string }) => [x.id, x]),
    ) as Record<string, { meteringLost?: number }>;
    expect(byId.a?.meteringLost).toBe(2);
    expect(byId.b).not.toHaveProperty('meteringLost');

    // Without a request log the count is unknown and left out.
    await app?.close();
    const off = await status(await build(pool));
    expect(off.credit.accounts[0]).not.toHaveProperty('meteringLost');
  });

  it('no request in the last 24 h: credits left are known, hours left are not (no division by 0)', async () => {
    const pool = makePool(['a']);
    vi.mocked(SingleTokenManager.prototype.getUsageLimits).mockResolvedValue(usage(400, 1000));
    await pool.refreshQuota('a');
    const log = fakeLog([[Date.now() - 25 * HOUR, 99]]); // outside the window
    const s = await status(await build(pool, log.store));
    expect(s.credit).toMatchObject({ left: 600, used24h: 0 });
    expect(s.credit).not.toHaveProperty('hoursLeft');
    expect(JSON.stringify(s)).not.toMatch(/Infinity|NaN|null/);
  });

  it('hours left = credits left / (last 24 h credits / 24)', async () => {
    const pool = makePool(['a']);
    vi.mocked(SingleTokenManager.prototype.getUsageLimits).mockResolvedValue(usage(400, 1000));
    await pool.refreshQuota('a');
    const log = fakeLog([
      [Date.now() - 2 * HOUR, 30],
      [Date.now() - 23 * HOUR, 18],
    ]);
    const before = Date.now();
    const s = await status(await build(pool, log.store));
    // 48 credits in 24 h = 2 per hour; 600 left.
    expect(s.credit).toMatchObject({ left: 600, used24h: 48, hoursLeft: 300 });
    expect(log.cutoffs[0]).toBeGreaterThanOrEqual(before - 24 * HOUR);
    expect(log.cutoffs[0]).toBeLessThanOrEqual(Date.now() - 24 * HOUR);
  });

  it('without a request log there is no 24 h usage and no hours left', async () => {
    const pool = makePool(['a']);
    const s = await status(await build(pool));
    expect(s.credit).not.toHaveProperty('used24h');
    expect(s.credit).not.toHaveProperty('hoursLeft');
  });

  it('an empty pool answers without error', async () => {
    const s = await status(await build(makePool([]), fakeLog([]).store));
    expect(s).toMatchObject({ accounts: 0, credit: { left: 0, used24h: 0, usedElsewhere: 0 } });
    expect(s.credit.accounts).toEqual([]);
    expect(s.credit).not.toHaveProperty('hoursLeft');
  });
});

describe('GET /admin: the page shows the audit', () => {
  it('has the audit column, the mark, credits left and the dash for unknown hours', async () => {
    const res = await (await build(makePool([]))).inject({ method: 'GET', url: '/admin' });
    expect(res.statusCode).toBe(200);
    const html = res.body;
    expect(html).toContain('<th>本期对账</th>');
    expect(html).toContain('他处在用');
    expect(html).toContain('计费丢失');
    expect(html).toContain('会让差额偏大');
    expect(html).toContain('可用积分');
    expect(html).toContain('约可用');
    expect(html).toContain("'—'");
    // The empty-pool row spans every column of the account table.
    const headers =
      html.match(/<thead><tr>((?:(?!<\/tr>)[\s\S])*)<\/tr><\/thead>\s*<tbody id="rows">/)?.[1] ??
      '';
    expect(headers).toContain('<th>名称</th>');
    const columns = (headers.match(/<th[ >]/g) ?? []).length;
    expect(columns).toBe(10);
    expect(html).toContain(`colspan="${columns}" class="empty">还没有账号`);
  });
});
