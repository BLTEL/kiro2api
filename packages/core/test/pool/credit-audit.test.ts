import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KiroCredentials } from '../../src/kiro/model/credentials.js';
import type { Bonus, UsageLimitsResponse } from '../../src/kiro/model/usage-limits.js';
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

/** A quota answer without any reset time (no `nextDateReset`), optionally with extra grants. */
function usageWithoutReset(current: number, bonuses: Bonus[] = []): UsageLimitsResponse {
  return {
    usageBreakdownList: [
      {
        currentUsage: current,
        currentUsageWithPrecision: current,
        usageLimit: 10_000,
        usageLimitWithPrecision: 10_000,
        bonuses,
      },
    ],
  };
}

function bonus(used: number, expiresAt: number, status = 'ACTIVE'): Bonus {
  return { currentUsage: used, usageLimit: 500, status, expiresAt };
}

let dir: string;
let file: string;
let quota: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // Only the clock is faked: over-the-line queries must be 10 minutes apart to count.
  vi.useFakeTimers({ toFake: ['Date'] });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro2api-audit-'));
  file = path.join(dir, 'accounts.json');
  quota = vi
    .spyOn(SingleTokenManager.prototype, 'getUsageLimits')
    .mockRejectedValue(new Error('no upstream in tests'));
});

afterEach(() => {
  vi.useRealTimers();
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

const STRIKE_GAP_MS = 10 * 60_000;

/** A quota query `afterMs` after the previous one (default 10 min, so an over-the-line one counts). */
async function check(pool: AccountPool, afterMs = STRIKE_GAP_MS): Promise<void> {
  vi.setSystemTime(Date.now() + afterMs);
  await pool.refreshQuota('a');
}

describe('credit audit: our count against the upstream one', () => {
  it('an account that joins with 100 used upstream and nothing billed here has gap 0', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await check(pool);
    expect(auditOf(pool)).toMatchObject({
      baseline: 100,
      periodCredits: 0,
      lastCheck: { upstream: 100, ours: 0, gap: 0 },
      strikes: 0,
      usedElsewhere: false,
    });
    await check(pool);
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 0 }, usedElsewhere: false });
  });

  it('flags after 3 refreshes in a row 40 above 100 + 50, not after 2, and clears when it falls back', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await check(pool);
    pool.recordCredits('a', 20);
    pool.recordCredits('a', 30);
    expect(auditOf(pool)?.periodCredits).toBe(50);

    quota.mockResolvedValue(usage(190, reset));
    await check(pool);
    await check(pool);
    expect(auditOf(pool)).toMatchObject({
      lastCheck: { upstream: 190, ours: 50, gap: 40 },
      strikes: 2,
      usedElsewhere: false,
    });

    await check(pool);
    expect(auditOf(pool)).toMatchObject({ strikes: 3, usedElsewhere: true });

    // The gap falls back under max(30, 10 %): the mark goes away.
    quota.mockResolvedValue(usage(160, reset));
    await check(pool);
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
    await check(pool);
    pool.recordCredits('a', 50);
    for (const upstream of [190, 190, 150, 190, 190]) {
      quota.mockResolvedValue(usage(upstream, reset));
      await check(pool);
    }
    expect(auditOf(pool)).toMatchObject({ strikes: 2, usedElsewhere: false });
  });

  it('the threshold grows with our own count: 10 % of it once that is over 30', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(0, reset));
    await check(pool);
    pool.recordCredits('a', 1000);
    // gap 40 < max(30, 100): not over the line.
    quota.mockResolvedValue(usage(1040, reset));
    for (let i = 0; i < 3; i++) await check(pool);
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 40 }, usedElsewhere: false });
    // gap 100 >= 100: over the line.
    quota.mockResolvedValue(usage(1100, reset));
    for (let i = 0; i < 3; i++) await check(pool);
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 100 }, usedElsewhere: true });
  });

  it('a new upstream period resets our count and the baseline, without a false mark', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await check(pool);
    pool.recordCredits('a', 50);
    quota.mockResolvedValue(usage(150, reset));
    await check(pool);
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 0 } });

    // The upstream rolled over (new reset time). 45 credits were billed here after the
    // rollover but before this query saw it; they are already in the upstream's 45.
    pool.recordCredits('a', 45);
    const next = reset + 30 * DAY_S;
    quota.mockResolvedValue(usage(45, next));
    await check(pool);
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
    for (let i = 0; i < 3; i++) await check(pool);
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
    await check(pool);
    quota.mockResolvedValue(usage(500, reset));
    for (let i = 0; i < 3; i++) await check(pool);
    expect(auditOf(pool)?.usedElsewhere).toBe(true);

    quota.mockResolvedValue(usage(0, reset + 30 * DAY_S));
    await check(pool);
    expect(auditOf(pool)).toMatchObject({ baseline: 0, strikes: 0, usedElsewhere: false });
  });

  it('without a reset time from the upstream, usage falling below the baseline starts a new period', async () => {
    const { pool } = makePool(['a']);
    quota.mockResolvedValue(usageWithoutReset(100));
    await check(pool);
    pool.recordCredits('a', 50);
    quota.mockResolvedValue(usageWithoutReset(150));
    await check(pool);
    expect(auditOf(pool)).toMatchObject({ baseline: 100, lastCheck: { gap: 0 } });

    // Next month: the upstream counts from 0 again (20 already used), and says no reset time.
    quota.mockResolvedValue(usageWithoutReset(20));
    await check(pool);
    expect(auditOf(pool)).toMatchObject({
      baseline: 20,
      periodCredits: 0,
      lastCheck: { upstream: 20, ours: 0, gap: 0 },
      strikes: 0,
    });
    // Use elsewhere in the new month is seen again.
    pool.recordCredits('a', 10);
    quota.mockResolvedValue(usageWithoutReset(70));
    await check(pool);
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 40 }, strikes: 1 });
  });

  it('extra credits whose usage drops out of the upstream total start a new period and clear the mark', async () => {
    const { pool } = makePool(['a']);
    const later = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usageWithoutReset(0, [bonus(80, later)]));
    await check(pool);
    quota.mockResolvedValue(usageWithoutReset(0, [bonus(200, later)]));
    for (let i = 0; i < 3; i++) await check(pool);
    expect(auditOf(pool)).toMatchObject({ baseline: 80, usedElsewhere: true });

    // The grant is no longer active: its 200 used are gone from the upstream total.
    quota.mockResolvedValue(usageWithoutReset(0, [bonus(200, later, 'EXPIRED')]));
    await check(pool);
    expect(auditOf(pool)).toMatchObject({ baseline: 0, strikes: 0, usedElsewhere: false });
    pool.recordCredits('a', 10);
    quota.mockResolvedValue(usageWithoutReset(50, [bonus(200, later, 'EXPIRED')]));
    await check(pool);
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 40 }, strikes: 1 });
  });

  it('over-the-line queries closer than 10 minutes to the last counted one only update the last check', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await check(pool);
    pool.recordCredits('a', 50);
    quota.mockResolvedValue(usage(190, reset));
    await check(pool); // counted: 1
    quota.mockResolvedValue(usage(195, reset));
    await check(pool, 5_000);
    expect(auditOf(pool)).toMatchObject({ lastCheck: { gap: 45 }, strikes: 1 });
    await check(pool, 9 * 60_000); // 9 min 5 s after the counted one
    expect(auditOf(pool)?.strikes).toBe(1);
    await check(pool, 60_000); // 10 min 5 s: counted: 2
    expect(auditOf(pool)?.strikes).toBe(2);
    await check(pool); // counted: 3
    expect(auditOf(pool)).toMatchObject({ strikes: 3, usedElsewhere: true });
  });

  it('a burst of quota queries (refresh all, or one next to a background query) cannot reach the mark', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await check(pool);
    pool.recordCredits('a', 50);
    quota.mockResolvedValue(usage(190, reset));
    for (let i = 0; i < 5; i++) await check(pool, 1_000);
    expect(auditOf(pool)).toMatchObject({
      lastCheck: { gap: 40 },
      strikes: 1,
      usedElsewhere: false,
    });
  });

  it('a query under the line clears the streak and the mark at once, also within 10 minutes', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(0, reset));
    await check(pool);
    quota.mockResolvedValue(usage(500, reset));
    for (let i = 0; i < 3; i++) await check(pool);
    expect(auditOf(pool)?.usedElsewhere).toBe(true);
    quota.mockResolvedValue(usage(10, reset));
    await check(pool, 1_000);
    expect(auditOf(pool)).toMatchObject({ strikes: 0, usedElsewhere: false });
  });

  it('a failed quota query leaves the audit as it was', async () => {
    const { pool } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(0, reset));
    await check(pool);
    quota.mockResolvedValue(usage(100, reset));
    await check(pool);
    await check(pool);
    quota.mockRejectedValue(new Error('upstream down'));
    await expect(pool.refreshQuota('a')).rejects.toThrow('upstream down');
    expect(auditOf(pool)).toMatchObject({ strikes: 2, usedElsewhere: false });
  });

  it('a rollback to a gateway without the audit and back does not turn our own billing into a gap', async () => {
    const { pool, store } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await check(pool);
    pool.recordCredits('a', 50);
    store.saveNow();

    // The older gateway keeps the audit object as it is and adds what it bills to stats only.
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.accounts[0].stats.credits += 200;
    fs.writeFileSync(file, JSON.stringify(raw));
    const again = new AccountStore(file);
    again.load();
    const back = new AccountPool(config, again);

    quota.mockResolvedValue(usage(350, reset));
    for (let i = 0; i < 3; i++) await check(back);
    expect(auditOf(back)).toMatchObject({
      periodCredits: 250,
      lastCheck: { upstream: 350, ours: 250, gap: 0 },
      strikes: 0,
      usedElsewhere: false,
    });
  });

  it('persists the audit, so a restart keeps counting where it was', async () => {
    const { pool, store } = makePool(['a']);
    const reset = nowS() + 10 * DAY_S;
    quota.mockResolvedValue(usage(100, reset));
    await check(pool);
    pool.recordCredits('a', 5);
    store.saveNow();

    const again = new AccountStore(file);
    again.load();
    expect(again.get('a')?.audit).toMatchObject({ period: { baseline: 100, creditsAtStart: 7.5 } });
    expect(auditOf(new AccountPool(config, again))).toMatchObject({
      baseline: 100,
      periodCredits: 5,
    });
  });
});

describe('accounts.json written before the credit audit', () => {
  it('loads, starts the pool, and gives the new fields their defaults', () => {
    const { pool, store } = makePool(['a', 'b']);
    expect(store.get('a')?.audit).toEqual(emptyAudit());
    expect(emptyAudit()).toEqual({ strikes: 0, usedElsewhere: false });
    const view = pool.list().find((x) => x.id === 'a');
    expect(view?.stats).toMatchObject({ requests: 3, credits: 7.5 });
    expect(view?.audit).toEqual({ periodCredits: 0, strikes: 0, usedElsewhere: false });
    // Not started yet: billing still adds up in the lifetime stats; the first quota query
    // takes the upstream usage, these credits included, as the baseline.
    pool.recordCredits('a', 2);
    expect(pool.list().find((x) => x.id === 'a')?.stats.credits).toBe(9.5);
    expect(pool.list().find((x) => x.id === 'a')?.audit?.periodCredits).toBe(0);
  });

  it('fills missing keys of a partial audit object', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        accounts: [{ ...oldFormatAccount('a'), audit: { strikes: 1 } }],
      }),
    );
    const store = new AccountStore(file);
    store.load();
    expect(store.get('a')?.audit).toEqual({ ...emptyAudit(), strikes: 1 });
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
