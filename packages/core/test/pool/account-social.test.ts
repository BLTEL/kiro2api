/**
 * Pool accounts that sign in with GitHub / Google.
 *
 * What is pinned here: a pasted social credential becomes an account and is refreshed against
 * Kiro's own auth service rather than AWS SSO OIDC (the trap: no device registration, so an
 * OIDC `CreateToken` would fail on the missing clientId and cool the account down for ever);
 * the profile ARN is the fixed shared one and `ListAvailableProfiles` is never called; a dead
 * refresh token disables the account while rate limiting does not; the token never comes back
 * through the admin API; and OIDC / API-key accounts refresh exactly as they did before.
 *
 * The request wire itself is pinned in `test/kiro/social-refresh.test.ts`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AxiosInstance } from 'axios';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every refresh in this file must be intercepted at the HTTP boundary, not with a spy on the
// module's own exports: `refreshCredential` calls `refreshToken` / `refreshSocialToken` as
// intra-module references, which `vi.spyOn(tokenManager, …)` does not replace — the real
// function would run and send a real request upstream.
vi.mock('axios', () => ({ default: { create: vi.fn() } }));

import axios from 'axios';
import {
  credentialEffectiveApiRegion,
  type KiroCredentials,
} from '../../src/kiro/model/credentials.js';
import type { UsageLimitsResponse } from '../../src/kiro/model/usage-limits.js';
import {
  KiroHttpError,
  RefreshTokenInvalidError,
  SingleTokenManager,
  SOCIAL_PROFILE_ARN,
} from '../../src/kiro/token-manager.js';
import type { Config } from '../../src/model/config.js';
import { AccountPool } from '../../src/pool/account-pool.js';
import { AccountStore } from '../../src/pool/account-store.js';
import type { DeviceLoginManager } from '../../src/pool/device-login.js';
import type { EgressRegistry } from '../../src/pool/egress-registry.js';
import { parseImport } from '../../src/pool/import-credentials.js';
import * as profiles from '../../src/pool/profiles.js';
import { registerAdminRoutes } from '../../src/routes/admin.js';
import { logger } from '../../src/shared/logger.js';

const config = { region: 'us-east-1', apiKey: 'test', upstreamMaxSockets: 4 } as Config;
const ADMIN_KEY = 'admin';
const SOCIAL_TOKEN = 'social-refresh-token-under-test';

function socialCredentials(token = SOCIAL_TOKEN): KiroCredentials {
  return { authMethod: 'social', refreshToken: token };
}

function usage(email = 'social@example.com'): UsageLimitsResponse {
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
    userInfo: { email },
  };
}

let dir: string;
let store: AccountStore;
/** Every refresh request this file's code paths sent, URL first. */
let posted: string[];

/**
 * Answer every refresh with a fresh token. The social endpoint and AWS SSO OIDC are told apart
 * by URL, so a credential sent to the wrong one shows up as a wrong URL in `posted` rather than
 * as a passing test.
 */
function mockRefreshHttp(over: Record<string, unknown> = {}): void {
  const post = vi.fn(async (url: string) => {
    posted.push(url);
    return {
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {} as never,
      data: { accessToken: 'fresh', expiresIn: 3600, ...over },
    };
  });
  vi.mocked(axios.create).mockReturnValue({ post } as unknown as AxiosInstance);
}

/** URLs of the refreshes that went to Kiro's social auth service. */
function socialPosts(): string[] {
  return posted.filter((u) => u.includes('auth.desktop.kiro.dev'));
}

/** URLs of the refreshes that went to AWS SSO OIDC. */
function oidcPosts(): string[] {
  return posted.filter((u) => u.includes('oidc.') && u.includes('amazonaws.com'));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro2api-social-'));
  store = new AccountStore(path.join(dir, 'accounts.json'));
  posted = [];
  vi.mocked(axios.create).mockReset();
  mockRefreshHttp();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('SingleTokenManager with a social credential', () => {
  const noPersistence = { save: () => undefined, reload: () => undefined };

  it('refreshes against the Kiro auth service, never AWS SSO OIDC', async () => {
    // No expiresAt: `isTokenExpired` says true, so this is the path that used to brick the
    // account by sending it to OIDC `CreateToken` without a clientId.
    const manager = new SingleTokenManager(config, socialCredentials(), noPersistence);
    const ctx = await manager.acquireContext();

    expect(ctx.token).toBe('fresh');
    expect(socialPosts()).toHaveLength(1);
    expect(oidcPosts()).toEqual([]);
  });

  it('refreshes on a forced refresh too, by the same branch', async () => {
    const manager = new SingleTokenManager(config, socialCredentials(), noPersistence);
    await manager.forceRefreshToken();
    expect(socialPosts()).toHaveLength(1);
    expect(oidcPosts()).toEqual([]);
    expect((await manager.acquireContext()).token).toBe('fresh');
  });

  it('persists a rotated refresh token, so the old one is not reused', async () => {
    mockRefreshHttp({ refreshToken: 'rotated' });
    const saved: KiroCredentials[] = [];
    const manager = new SingleTokenManager(
      config,
      socialCredentials(),
      { save: (c) => saved.push(c), reload: () => undefined },
      () => undefined,
    );
    await manager.acquireContext();
    expect(saved.at(-1)?.refreshToken).toBe('rotated');
    expect(manager.credentials().refreshToken).toBe('rotated');
  });

  it('keeps an OIDC credential on the OIDC path', async () => {
    const manager = new SingleTokenManager(
      config,
      { refreshToken: 'r', clientId: 'c', clientSecret: 's', region: 'us-east-1' },
      noPersistence,
    );
    await manager.acquireContext();
    expect(oidcPosts()).toHaveLength(1);
    expect(socialPosts()).toEqual([]);
  });

  it('stays usable when the refresh response names no expiry', async () => {
    // `expiresIn` is optional in the response. Without a default the refreshed credential has
    // no `expiresAt`, `isTokenExpired` answers true, and `doRefresh` throws the whole response
    // away — including a rotated refresh token, so the next refresh sends the dead old one,
    // gets a 401, and the account is disabled for good. Review finding on PR #20.
    mockRefreshHttp({ expiresIn: undefined, refreshToken: 'rotated' });
    const saved: KiroCredentials[] = [];
    const manager = new SingleTokenManager(
      config,
      socialCredentials(),
      { save: (c) => saved.push(c), reload: () => undefined },
      () => undefined,
    );

    const ctx = await manager.acquireContext();
    expect(ctx.token).toBe('fresh');
    expect(manager.credentials().expiresAt).toBeDefined();
    // The rotated token survives: it is what the next refresh must send.
    expect(saved.at(-1)?.refreshToken).toBe('rotated');
    expect(manager.credentials().refreshToken).toBe('rotated');
  });

  it('does not refresh again on every request after an expiry-less response', async () => {
    // The default must sit outside the 10-minute "expiring soon" window, or each request would
    // trigger a fresh refresh call.
    mockRefreshHttp({ expiresIn: undefined });
    const manager = new SingleTokenManager(config, socialCredentials(), noPersistence);
    await manager.acquireContext();
    await manager.acquireContext();
    await manager.acquireContext();
    expect(socialPosts()).toHaveLength(1);
  });
});

describe('the API region of a social account', () => {
  const euConfig = { ...config, region: 'eu-central-1' } as Config;

  it('is us-east-1 even when the gateway runs in another region', async () => {
    // Social logins have one shared profile, and it lives in us-east-1. Falling back to the
    // gateway's own region would send conversation requests to `runtime.eu-central-1.kiro.dev`.
    const manager = new SingleTokenManager(euConfig, socialCredentials(), {
      save: () => undefined,
      reload: () => undefined,
    });
    const ctx = await manager.acquireContext();
    expect(credentialEffectiveApiRegion(ctx.credentials, euConfig)).toBe('us-east-1');
  });

  it('is us-east-1 for an imported credential that skips both refresh and discovery', async () => {
    // A still-valid accessToken plus a carried profileArn means neither path runs, so the
    // region cannot be patched in there: it must come from the credential kind itself.
    const carried: KiroCredentials = {
      ...socialCredentials(),
      accessToken: 'still-valid',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      profileArn: SOCIAL_PROFILE_ARN,
    };
    expect(credentialEffectiveApiRegion(carried, euConfig)).toBe('us-east-1');
  });

  it('follows the region of a profile the upstream named instead', () => {
    const named: KiroCredentials = {
      ...socialCredentials(),
      profileArn: 'arn:aws:codewhisperer:eu-central-1:1:profile/X',
    };
    expect(credentialEffectiveApiRegion(named, config)).toBe('eu-central-1');
  });

  it('leaves the region of other credential kinds exactly as before', () => {
    // Unchanged for OIDC and API key: their own apiRegion, else the gateway's region.
    expect(credentialEffectiveApiRegion({ refreshToken: 'r', clientId: 'c' }, euConfig)).toBe(
      'eu-central-1',
    );
    expect(credentialEffectiveApiRegion({ authMethod: 'api-key', kiroApiKey: 'k' }, euConfig)).toBe(
      'eu-central-1',
    );
    expect(
      credentialEffectiveApiRegion(
        { refreshToken: 'r', clientId: 'c', apiRegion: 'ap-east-1' },
        euConfig,
      ),
    ).toBe('ap-east-1');
  });
});

describe('a social refresh token never reaches the logs', () => {
  const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

  /** Every argument any log call received, serialised. Raw args, so pino's redact cannot hide a leak. */
  function captureLogs(): () => string {
    const calls: unknown[][] = [];
    for (const level of LEVELS) {
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => {
        calls.push(args);
      }) as never);
    }
    return () => JSON.stringify(calls);
  }

  async function refreshWith(status: number, data: unknown): Promise<void> {
    const post = vi.fn(async (url: string) => {
      posted.push(url);
      return { status, statusText: '', headers: {}, config: {} as never, data };
    });
    vi.mocked(axios.create).mockReturnValue({ post } as unknown as AxiosInstance);
    const manager = new SingleTokenManager(config, socialCredentials(), {
      save: () => undefined,
      reload: () => undefined,
    });
    await manager.acquireContext().catch(() => undefined);
  }

  it('on success, on a dead token, when rate limited and on a server error', async () => {
    const logs = captureLogs();
    await refreshWith(200, { accessToken: 'fresh', expiresIn: 3600 });
    await refreshWith(401, { message: 'Bad credentials' });
    await refreshWith(429, { message: 'Too many requests' });
    await refreshWith(503, { message: 'unavailable' });

    const all = logs();
    // Something was logged, or the assertion below would pass vacuously.
    expect(all).toContain('social-refresh');
    expect(all).not.toContain(SOCIAL_TOKEN);
  });
});

describe('the profile of a social account', () => {
  it('is the fixed shared ARN, with no profile listing', async () => {
    vi.spyOn(SingleTokenManager.prototype, 'getUsageLimits').mockResolvedValue(usage());
    vi.spyOn(SingleTokenManager.prototype, 'listAvailableModels').mockResolvedValue([]);

    // A still-valid access token and no profileArn: no refresh runs (so it cannot fill the
    // ARN in), and the profile resolver is what decides. That is the path under test — with a
    // stale token the refresh fills the ARN first and the resolver is never reached.
    const pool = new AccountPool(config, store);
    const { id } = await pool.addAccount({
      name: 'gh',
      source: 'social',
      credentials: {
        ...socialCredentials(),
        accessToken: 'still-valid',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    });

    const ctx = await pool.acquireContext({ accountId: id } as never);
    expect(ctx.credentials.profileArn).toBe(SOCIAL_PROFILE_ARN);
    // No refresh happened, so the ARN did come from the resolver.
    expect(socialPosts()).toEqual([]);
    // The point of the fixed ARN: a social account has no profile to list, so nothing may go
    // to ListAvailableProfiles (it lives on the CodeWhisperer / q hosts).
    expect(posted.filter((u) => /codewhisperer\.|\/\/q\./.test(u))).toEqual([]);
  });

  it('names the account that the upstream shares across social logins', () => {
    expect(profiles.socialProfile()).toEqual({
      profileArn: 'arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK',
      apiRegion: 'us-east-1',
    });
  });
});

describe('a social account whose refresh fails', () => {
  /** Add a verified social account, then let its refreshes fail with `err`. */
  async function poolWithFailingRefresh(err: Error) {
    vi.spyOn(SingleTokenManager.prototype, 'getUsageLimits').mockResolvedValue(usage());
    vi.spyOn(SingleTokenManager.prototype, 'listAvailableModels').mockResolvedValue([]);
    const pool = new AccountPool(config, store);
    const { id } = await pool.addAccount({
      name: 'gh',
      source: 'social',
      credentials: socialCredentials(),
    });
    // The credential is stale again, so the next routing attempt refreshes — and fails.
    vi.spyOn(SingleTokenManager.prototype, 'acquireContext').mockRejectedValue(err);
    return { pool, id };
  }

  it('is disabled for good when the refresh token is dead', async () => {
    // Only a new sign-in can fix this one, so the pool must stop picking the account.
    const { pool, id } = await poolWithFailingRefresh(
      new RefreshTokenInvalidError('social login refreshToken invalidated (invalid_grant)'),
    );
    await pool.acquireContext({}).catch(() => undefined);

    const after = pool.list().find((a) => a.id === id);
    expect(after?.enabled).toBe(false);
    expect(after?.disabledReason).toMatch(/refresh token rejected/);
    // Disabled for good, not until a time: no auto-enable can bring it back.
    expect(after?.autoEnableAt).toBeUndefined();
  });

  it('is only cooled down when the auth service rate limits, not disabled', async () => {
    // The token is still good, the service is just busy: disabling would lose the account
    // over a transient 429.
    const { pool, id } = await poolWithFailingRefresh(
      new KiroHttpError(429, 'Rate limited', '{"message":"Too many requests"}'),
    );
    await pool.acquireContext({}).catch(() => undefined);

    const after = pool.list().find((a) => a.id === id);
    expect(after?.enabled).toBe(true);
    expect(after?.disabledReason).toBeUndefined();
  });
});

describe('a 401 from the auth service, end to end through the real refresh', () => {
  /** Answer the next refreshes in order: each entry is one response. */
  function respondInTurn(...replies: Array<{ status: number; data: unknown }>): void {
    const post = vi.fn(async (url: string) => {
      posted.push(url);
      const r = replies.shift() ?? { status: 500, data: 'no reply queued' };
      return { status: r.status, statusText: '', headers: {}, config: {} as never, data: r.data };
    });
    vi.mocked(axios.create).mockReturnValue({ post } as unknown as AxiosInstance);
  }

  const OK = { status: 200, data: { accessToken: 'fresh', expiresIn: 3600 } };
  const BAD = { status: 401, data: { message: 'Bad credentials' } };

  it('disables an account whose refresh once worked: the wire is proven, so the token died', async () => {
    vi.spyOn(SingleTokenManager.prototype, 'getUsageLimits').mockResolvedValue(usage());
    vi.spyOn(SingleTokenManager.prototype, 'listAvailableModels').mockResolvedValue([]);
    respondInTurn(OK, BAD);
    const pool = new AccountPool(config, store);
    // First refresh succeeds while the account is added and verified.
    const { id } = await pool.addAccount({
      name: 'gh',
      source: 'social',
      credentials: socialCredentials(),
    });
    // The proof is persisted with the credential, so it survives a restart.
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')) as {
      accounts: Array<{ id: string; credentials: KiroCredentials }>;
    };
    expect(stored.accounts.find((a) => a.id === id)?.credentials.socialRefreshVerifiedAt).toEqual(
      expect.any(String),
    );

    // Then the token expires, and the refresh that routing triggers is refused with a 401.
    // (Routing is where the pool turns a dead refresh token into a disable; moving the clock
    // past the expiry is what makes `acquireContext` refresh at all.)
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 2 * 3600_000);
    await pool.acquireContext({}).catch(() => undefined);
    const after = pool.list().find((a) => a.id === id);
    expect(after?.enabled).toBe(false);
    expect(after?.disabledReason).toMatch(/refresh token rejected/);
  });

  it('only cools down an account that never refreshed: the 401 may be our own wire', async () => {
    vi.spyOn(SingleTokenManager.prototype, 'getUsageLimits').mockResolvedValue(usage());
    vi.spyOn(SingleTokenManager.prototype, 'listAvailableModels').mockResolvedValue([]);
    respondInTurn(BAD, BAD, BAD);
    const pool = new AccountPool(config, store);
    const { id } = await pool.addAccount({
      name: 'gh',
      source: 'social',
      credentials: socialCredentials(),
    });
    await pool.acquireContext({}).catch(() => undefined);

    const after = pool.list().find((a) => a.id === id);
    // Kept in the pool, unverified: no disable on a 401 that could be a malformed request.
    expect(after?.enabled).toBe(true);
    expect(after?.disabledReason).toBeUndefined();
    // And the proof was never written, since nothing ever succeeded.
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8')) as {
      accounts: Array<{ id: string; credentials: KiroCredentials }>;
    };
    expect(
      stored.accounts.find((a) => a.id === id)?.credentials.socialRefreshVerifiedAt,
    ).toBeUndefined();
  });
});

describe('admin API with a social credential', () => {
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

  function importText(text: string) {
    return app.inject({
      method: 'POST',
      url: '/admin/api/accounts/import',
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
      payload: { text },
    });
  }

  it('imports a pasted social credential and never echoes the token', async () => {
    const r = await importText(JSON.stringify(socialCredentials()));
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain(SOCIAL_TOKEN);

    const [view] = pool.list();
    expect(view.source).toBe('social');
    expect(view.hasRefreshToken).toBe(true);
    expect(JSON.stringify(view)).not.toContain(SOCIAL_TOKEN);

    const listed = await app.inject({
      method: 'GET',
      url: '/admin/api/accounts',
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(listed.body).not.toContain(SOCIAL_TOKEN);
  });

  it('refuses a social credential the pool already holds', async () => {
    expect((await importText(JSON.stringify(socialCredentials()))).statusCode).toBe(200);
    const again = await importText(JSON.stringify(socialCredentials()));
    expect(again.statusCode).toBe(200);
    expect(again.json().duplicates).toHaveLength(1);
    expect(again.body).not.toContain(SOCIAL_TOKEN);
    expect(pool.list()).toHaveLength(1);
  });

  it('takes a social credential pasted onto an existing social account', async () => {
    await importText(JSON.stringify(socialCredentials()));
    const [account] = pool.list();

    const r = await app.inject({
      method: 'PUT',
      url: `/admin/api/accounts/${account.id}/credentials`,
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
      payload: { text: JSON.stringify(socialCredentials('a-newer-social-token')) },
    });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain('a-newer-social-token');
    expect(pool.list()).toHaveLength(1);
    expect(pool.list()[0].source).toBe('social');
  });
});

describe('parseImport keeps the other credential kinds unchanged', () => {
  it('still reads an OIDC credential and an API key pasted next to a social one', () => {
    const parsed = parseImport(
      [
        JSON.stringify(socialCredentials()),
        JSON.stringify({ refreshToken: 'r', clientId: 'c', clientSecret: 's' }),
        JSON.stringify({ kiroApiKey: 'k' }),
      ].join('\n'),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.accounts.map((a) => a.source).sort()).toEqual(['api-key', 'import', 'social']);
  });
});
