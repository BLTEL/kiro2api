import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KiroCredentials } from '../../src/kiro/model/credentials.js';
import type { UsageLimitsResponse } from '../../src/kiro/model/usage-limits.js';
import { SingleTokenManager } from '../../src/kiro/token-manager.js';
import type { Config } from '../../src/model/config.js';
import { AccountPool } from '../../src/pool/account-pool.js';
import { AccountStore, emptyAudit } from '../../src/pool/account-store.js';

const config = {
  host: '127.0.0.1',
  port: 8080,
  region: 'us-east-1',
  apiKey: 'test',
  countTokensAuthType: 'x-api-key',
  extractThinking: true,
  autoCaptureProfile: false,
  loginLicense: 'pro',
  loginTimeoutMs: 300_000,
} as Config;

function credentials(id: string): KiroCredentials {
  return {
    accessToken: `token-${id}`,
    refreshToken: `refresh-${id}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    clientId: 'cid',
    clientSecret: 'secret',
    profileArn: 'arn-test',
    region: 'us-east-1',
  };
}

/** An accounts.json entry as written before the credit audit existed (no `audit`). */
function oldFormatAccount(id: string) {
  return {
    id,
    name: id,
    enabled: true,
    createdAt: '2026-11-01T00:00:00.000Z',
    source: 'import',
    credentials: credentials(id),
    quota: { current: 12, limit: 1000, sinceCheck: 0, checkedAt: '2026-11-01T00:00:00.000Z' },
    stats: { requests: 3, failures: 0, credits: 7.5 },
  };
}

const DAY_S = 86_400;
const nowS = () => Math.floor(Date.now() / 1000);

function usage(current: number, resetSec: number, limit = 10_000): UsageLimitsResponse {
  return {
    nextDateReset: resetSec,
    usageBreakdownList: [
      {
        currentUsage: current,
        currentUsageWithPrecision: current,
        usageLimit: limit,
        usageLimitWithPrecision: limit,
        bonuses: [],
        nextDateReset: resetSec,
      },
    ],
  };
}

let dir: string;
let file: string;
let quota: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro2api-audit-'));
  file = path.join(dir, 'accounts.json');
  quota = vi
    .spyOn(SingleTokenManager.prototype, 'getUsageLimits')
    .mockRejectedValue(new Error('no upstream in tests'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function makePool(ids: string[]): { pool: AccountPool; store: AccountStore } {
  fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: ids.map(oldFormatAccount) }));
  const store = new AccountStore(file);
  store.load();
  return { pool: new AccountPool(config, store), store };
}

const auditOf = (pool: AccountPool, id = 'a') => pool.list().find((x) => x.id === id)?.audit;

describe('credit audit: our count against the upstream one', () => {
  it('an account that joins with 100 used upstream and nothing billed here has gap 0', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({
      baseline: 100,
      periodCredits: 0,
      lastCheck: { upstream: 100, ours: 0, gap: 0 },
      strikes: 0,
      usedElsewhere: false,
    });
    await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 0 }, usedElsewhere: false });
  });

  it('flags after 3 refreshes in a row 40 above 100 + 50, not after 2, and clears when it falls back', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await pool.refreshQuota('a');
    pool.recordCredits('a', 20);
    pool.recordCredits('a', 30);
    expect(auditOf(pool)?.periodCredits).toBe(50);

    quota.mockResolvedValue(usage(190, reset));
    await pool.refreshQuota('a');
    await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({
      lastCheck: { upstream: 190, ours: 50, gap: 40 },
      strikes: 2,
      usedElsewhere: false,
    });

    await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({ strikes: 3, usedElsewhere: true });

    // The gap falls back under max(30, 10 %): the mark goes away.
    quota.mockResolvedValue(usage(160, reset));
    await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({
      lastCheck: { gap: 10 },
      strikes: 0,
      usedElsewhere: false,
    });
  });

  it('two refreshes over the line, one under, two over: never 3 in a row, never flagged', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await pool.refreshQuota('a');
    pool.recordCredits('a', 50);
    for (const upstream of [190, 190, 150, 190, 190]) {
      quota.mockResolvedValue(usage(upstream, reset));
      await pool.refreshQuota('a');
    }
    expect(auditOf(pool)).toMatchObject({ strikes: 2, usedElsewhere: false });
  });

  it('the threshold grows with our own count: 10 % of it once that is over 30', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(0, reset));
    await pool.refreshQuota('a');
    pool.recordCredits('a', 1000);
    // gap 40 < max(30, 100): not over the line.
    quota.mockResolvedValue(usage(1040, reset));
    for (let i = 0; i < 3; i++) await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 40 }, usedElsewhere: false });
    // gap 100 >= 100: over the line.
    quota.mockResolvedValue(usage(1100, reset));
    for (let i = 0; i < 3; i++) await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 100 }, usedElsewhere: true });
  });

  it('a new upstream period resets our count and the baseline, without a false mark', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await pool.refreshQuota('a');
    pool.recordCredits('a', 50);
    quota.mockResolvedValue(usage(150, reset));
    await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 0 } });

    // The upstream rolled over (new reset time). 45 credits were billed here after the
    // rollover but before this query saw it; they are already in the upstream's 45.
    pool.recordCredits('a', 45);
    const next = reset + 30 * DAY_S;
    quota.mockResolvedValue(usage(45, next));
    await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({
      periodCredits: 0,
      baseline: 45,
      periodResetsAt: new Date(next * 1000).toISOString(),
      lastCheck: { upstream: 45, ours: 0, gap: 0 },
      strikes: 0,
      usedElsewhere: false,
    });

    pool.recordCredits('a', 10);
    quota.mockResolvedValue(usage(55, next));
    for (let i = 0; i < 3; i++) await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({
      periodCredits: 10,
      lastCheck: { gap: 0 },
      usedElsewhere: false,
    });
  });

  it('a new period clears a mark set in the previous one', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(0, reset));
    await pool.refreshQuota('a');
    quota.mockResolvedValue(usage(500, reset));
    for (let i = 0; i < 3; i++) await pool.refreshQuota('a');
    expect(auditOf(pool)?.usedElsewhere).toBe(true);

    quota.mockResolvedValue(usage(0, reset + 30 * DAY_S));
    await pool.refreshQuota('a');
    expect(auditOf(pool)).toMatchObject({ baseline: 0, strikes: 0, usedElsewhere: false });
  });

  it('a failed quota query leaves the audit as it was', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(0, reset));
    await pool.refreshQuota('a');
    quota.mockResolvedValue(usage(100, reset));
    await pool.refreshQuota('a');
    await pool.refreshQuota('a');
    quota.mockRejectedValue(new Error('upstream down'));
    await expect(pool.refreshQuota('a')).rejects.toThrow('upstream down');
    expect(auditOf(pool)).toMatchObject({ strikes: 2, usedElsewhere: false });
  });

  it('persists the audit, so a restart keeps counting where it was', async () => {
    const { pool, store } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await pool.refreshQuota('a');
    pool.recordCredits('a', 5);
    store.saveNow();

    const again = new AccountStore(file);
    again.load();
    expect(again.get('a')?.audit).toMatchObject({ baseline: 100, periodCredits: 5 });
  });
});

describe('accounts.json written before the credit audit', () => {
  it('loads, starts the pool, and gives the new fields their defaults', () => {
    const { pool, store } = makePool(['a', 'b']);
    expect(store.get('a')?.audit).toEqual(emptyAudit());
    expect(emptyAudit()).toEqual({ periodCredits: 0, strikes: 0, usedElsewhere: false });
    const view = pool.list().find((x) => x.id === 'a');
    expect(view?.stats).toMatchObject({ requests: 3, credits: 7.5 });
    expect(view?.audit).toEqual(emptyAudit());
    // No baseline yet: billing still adds up, and does not touch lifetime stats semantics.
    pool.recordCredits('a', 2);
    expect(pool.list().find((x) => x.id === 'a')?.stats.credits).toBe(9.5);
    expect(pool.list().find((x) => x.id === 'a')?.audit?.periodCredits).toBe(2);
  });

  it('fills missing keys of a partial audit object', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        accounts: [{ ...oldFormatAccount('a'), audit: { baseline: 7 } }],
      }),
    );
    const store = new AccountStore(file);
    store.load();
    expect(store.get('a')?.audit).toEqual({ ...emptyAudit(), baseline: 7 });
  });
});

describe('pool credits left', () => {
  it('sums plan and extra credits left on enabled accounts, minus what was billed since the query', async () => {
    const { pool } = makePool(['a', 'b', 'c']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue({
      ...usage(400, reset, 1000),
      usageBreakdownList: [
        {
          ...usage(400, reset, 1000).usageBreakdownList[0],
          bonuses: [
            { currentUsage: 20, usageLimit: 100, status: 'ACTIVE', expiresAt: reset + DAY_S },
          ],
        },
      ],
    } as UsageLimitsResponse);
    await pool.refreshQuota('a'); // 600 plan + 80 extra
    quota.mockResolvedValue(usage(1000, reset, 1000));
    await pool.refreshQuota('b'); // used up: auto-disabled, counts 0
    pool.recordCredits('a', 30);
    // c still has its old snapshot: 1000 - 12.
    expect(pool.creditsLeft()).toBe(650 + 988);
    pool.update('c', { enabled: false });
    expect(pool.creditsLeft()).toBe(650);
  });

  it('is 0 with no accounts', () => {
    const { pool } = makePool([]);
    expect(pool.creditsLeft()).toBe(0);
  });
});
