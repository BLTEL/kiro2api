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
import type { KiroCredentials } from '../../src/kiro/model/credentials.js';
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
});

describe('the profile of a social account', () => {
  it('is the fixed shared ARN, with no profile listing', async () => {
    vi.spyOn(SingleTokenManager.prototype, 'getUsageLimits').mockResolvedValue(usage());
    vi.spyOn(SingleTokenManager.prototype, 'listAvailableModels').mockResolvedValue([]);

    const pool = new AccountPool(config, store);
    const { id } = await pool.addAccount({
      name: 'gh',
      source: 'social',
      credentials: socialCredentials(),
    });

    const ctx = await pool.acquireContext({ accountId: id } as never);
    expect(ctx.credentials.profileArn).toBe(SOCIAL_PROFILE_ARN);
    // The point of the fixed ARN: a social account has no profile to list, so nothing may go
    // to ListAvailableProfiles (it lives on the CodeWhisperer / q hosts).
    expect(posted.filter((u) => /codewhisperer\.|q\./.test(u))).toEqual([]);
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
