/**
 * HTTP contract tests for `refreshSocialToken` (GitHub / Google logins).
 *
 * ## Why this file exists
 *
 * A social credential is refreshed by **Kiro's own auth service**, not AWS SSO OIDC: another
 * host, another body, no device registration and no `amz-sdk-*` headers. None of it has
 * capture evidence — every constant here comes from reading the reference implementation
 * (see PITFALLS「社交登录凭据的刷新 wire」), so the whole request shape is asserted field by
 * field. If the upstream turns out to want something else, these assertions are the list of
 * what to change, and the static guard `test/static/kiro-wire-v3.test.ts` pins the host to
 * this one code path.
 *
 * What is pinned here: the URL and every header, the camelCase body, a rotated refresh token
 * replacing the one we sent, the shared profile ARN as the fallback, and the failure verdicts
 * that differ (400 + invalid_grant disables the account for ever; a 401 does so only once the
 * account has refreshed successfully, before that it only cools down like a 429). The refresh
 * token itself never reaches a thrown error's message. The upstream body
 * stays out of `KiroHttpError.message` (structured `upstreamBody` only) but is quoted in
 * `RefreshTokenInvalidError`, as on the OIDC path — that message only reaches the admin API.
 */

import type { AxiosInstance, AxiosResponse } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('axios', () => ({ default: { create: vi.fn() } }));

import axios from 'axios';
import type { KiroCredentials } from '../../src/kiro/model/credentials.js';
import { socialRefreshTokenOf } from '../../src/kiro/model/credentials.js';
import {
  KiroHttpError,
  RefreshTokenInvalidError,
  refreshCredential,
  refreshSocialToken,
  refreshToken,
  SOCIAL_PROFILE_ARN,
} from '../../src/kiro/token-manager.js';
import type { Config } from '../../src/model/config.js';

type CapturedCall = { url: string; body: unknown; headers: Record<string, unknown> };

function fakeAxios(response: Partial<AxiosResponse>, captured: CapturedCall[]): AxiosInstance {
  const post = vi.fn(async (url: string, body: unknown, config: Record<string, unknown>) => {
    captured.push({ url, body, headers: (config?.headers ?? {}) as Record<string, unknown> });
    return {
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {} as never,
      data: undefined,
      ...response,
    } as AxiosResponse;
  });
  return { post } as unknown as AxiosInstance;
}

const config = { region: 'us-east-1' } as Config;

function socialCredentials(over: Partial<KiroCredentials> = {}): KiroCredentials {
  return { authMethod: 'social', refreshToken: 'social-refresh-token', ...over };
}

let captured: CapturedCall[];

beforeEach(() => {
  captured = [];
  vi.mocked(axios.create).mockReset();
});

function respondWith(data: unknown, status = 200): void {
  vi.mocked(axios.create).mockReturnValue(fakeAxios({ status, data }, captured));
}

describe('refreshSocialToken request wire', () => {
  it('posts the refresh token to the Kiro auth service, nothing else in the body', async () => {
    respondWith({ accessToken: 'fresh', expiresIn: 3600 });
    await refreshSocialToken(socialCredentials());

    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken');
    // camelCase, and the *only* key: no clientId / clientSecret / grantType.
    expect(captured[0].body).toEqual({ refreshToken: 'social-refresh-token' });
  });

  it('sends exactly the four headers the reference implementation sends', async () => {
    respondWith({ accessToken: 'fresh' });
    await refreshSocialToken(socialCredentials());

    const headers = captured[0].headers;
    expect(headers).toEqual({
      'content-type': 'application/json',
      accept: '*/*',
      'accept-encoding': 'gzip',
      'user-agent': 'Kiro-CLI',
      host: 'prod.us-east-1.auth.desktop.kiro.dev',
    });
    // Not an AWS SDK endpoint: none of the retry headers the OIDC path sends, and no
    // `Connection` header (the capture does not show one).
    for (const absent of ['amz-sdk-invocation-id', 'amz-sdk-request', 'x-amzn-kiro-attempt']) {
      expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain(absent);
    }
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('connection');
  });

  it('ignores the credential region: the auth service is us-east-1 only', async () => {
    respondWith({ accessToken: 'fresh' });
    await refreshSocialToken(
      socialCredentials({ region: 'eu-central-1', authRegion: 'ap-east-1' }),
    );
    expect(captured[0].url).toContain('prod.us-east-1.auth.desktop.kiro.dev');
    expect(captured[0].url).not.toContain('eu-central-1');
    expect(captured[0].url).not.toContain('ap-east-1');
  });

  it('refuses a credential of any other kind', async () => {
    respondWith({ accessToken: 'fresh' });
    await expect(refreshSocialToken({ refreshToken: 'r', clientId: 'c' })).rejects.toThrow(
      /Missing refreshToken in social login credentials/,
    );
    await expect(refreshSocialToken(socialCredentials({ refreshToken: '' }))).rejects.toThrow(
      /Missing refreshToken in social login credentials/,
    );
    expect(captured).toEqual([]);
  });
});

describe('refreshSocialToken response handling', () => {
  it('takes the new access token and the expiry', async () => {
    respondWith({ accessToken: 'fresh', expiresIn: 3600 });
    const before = Date.now();
    const out = await refreshSocialToken(socialCredentials());

    expect(out.accessToken).toBe('fresh');
    const expiry = Date.parse(out.expiresAt ?? '');
    expect(expiry).toBeGreaterThanOrEqual(before + 3600_000);
    expect(expiry).toBeLessThanOrEqual(Date.now() + 3600_000);
    // The kind is kept, so the next refresh branches the same way.
    expect(out.authMethod).toBe('social');
  });

  it('replaces the refresh token when the response rotates it', async () => {
    respondWith({ accessToken: 'fresh', refreshToken: 'rotated' });
    const out = await refreshSocialToken(socialCredentials());
    expect(out.refreshToken).toBe('rotated');
  });

  it('keeps the refresh token we sent when the response carries none', async () => {
    respondWith({ accessToken: 'fresh' });
    const out = await refreshSocialToken(socialCredentials());
    expect(out.refreshToken).toBe('social-refresh-token');
  });

  it('marks the first success, and keeps that first time on later ones', async () => {
    respondWith({ accessToken: 'fresh' });
    const first = await refreshSocialToken(socialCredentials());
    expect(first.socialRefreshVerifiedAt).toBeDefined();

    const earlier = '2026-12-01T00:00:00.000Z';
    const later = await refreshSocialToken(socialCredentials({ socialRefreshVerifiedAt: earlier }));
    expect(later.socialRefreshVerifiedAt).toBe(earlier);
  });

  it('writes an expiry even when the response names none', async () => {
    // A credential without `expiresAt` reads as expired, and `doRefresh` would discard it.
    respondWith({ accessToken: 'fresh' });
    const before = Date.now();
    const out = await refreshSocialToken(socialCredentials());
    const expiry = Date.parse(out.expiresAt ?? '');
    // The 1-hour default: well past the 10-minute "expiring soon" window.
    expect(expiry).toBeGreaterThanOrEqual(before + 3600_000);
    expect(expiry).toBeLessThanOrEqual(Date.now() + 3600_000);
  });

  it('falls back to the shared profile ARN, and prefers the one upstream gives', async () => {
    respondWith({ accessToken: 'fresh' });
    expect((await refreshSocialToken(socialCredentials())).profileArn).toBe(SOCIAL_PROFILE_ARN);
    expect(SOCIAL_PROFILE_ARN).toBe(
      'arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK',
    );

    captured = [];
    respondWith({
      accessToken: 'fresh',
      profileArn: 'arn:aws:codewhisperer:us-east-1:1:profile/X',
    });
    expect((await refreshSocialToken(socialCredentials())).profileArn).toBe(
      'arn:aws:codewhisperer:us-east-1:1:profile/X',
    );

    // One the credential already had survives a response that names none.
    captured = [];
    respondWith({ accessToken: 'fresh' });
    const kept = await refreshSocialToken(
      socialCredentials({ profileArn: 'arn:aws:codewhisperer:us-east-1:2:profile/KEPT' }),
    );
    expect(kept.profileArn).toBe('arn:aws:codewhisperer:us-east-1:2:profile/KEPT');
  });
});

describe('refreshSocialToken failures', () => {
  const INVALID_BODY = JSON.stringify({
    error: 'invalid_grant',
    error_description: 'Invalid refresh token provided',
  });

  it('treats 400 + invalid_grant as a permanently dead refresh token', async () => {
    respondWith(INVALID_BODY, 400);
    await expect(refreshSocialToken(socialCredentials())).rejects.toBeInstanceOf(
      RefreshTokenInvalidError,
    );
  });

  it('treats 401 as a dead token only once the account has refreshed successfully', async () => {
    // Measured: an invalid token posted to the real endpoint answers
    // `401 {"message":"Bad credentials"}`, not the 400 + invalid_grant the reference
    // implementation describes. But with no capture of the wire, a 401 cannot tell "this token
    // was revoked" from "our request was malformed and the token never got read". One success
    // proves the wire works for the account; only after that does a 401 speak for the token.
    // Owner's call, 2027-01-01 (PR #20 review).
    respondWith('{"message":"Bad credentials"}', 401);
    const proven = await refreshSocialToken(
      socialCredentials({ socialRefreshVerifiedAt: '2027-01-01T00:00:00.000Z' }),
    ).catch((e: unknown) => e);
    expect(proven).toBeInstanceOf(RefreshTokenInvalidError);
    expect((proven as Error).message).toMatch(/HTTP 401/);
  });

  it('leaves a 401 before any success as a plain failure the pool only cools down', async () => {
    // Accepted cost: a token already dead at import never refreshes, so it keeps cooling down
    // and retrying instead of being disabled.
    respondWith('{"message":"Bad credentials"}', 401);
    const unproven = await refreshSocialToken(socialCredentials()).catch((e: unknown) => e);
    expect(unproven).toBeInstanceOf(KiroHttpError);
    expect(unproven).not.toBeInstanceOf(RefreshTokenInvalidError);
    expect((unproven as KiroHttpError).status).toBe(401);
  });

  it('takes 400 + invalid_grant as dead with or without a prior success', async () => {
    // That body names the refresh token as invalid, so no malformed request could produce it.
    respondWith(INVALID_BODY, 400);
    await expect(refreshSocialToken(socialCredentials())).rejects.toBeInstanceOf(
      RefreshTokenInvalidError,
    );
  });

  it('treats 429 as rate limiting, not as a dead token', async () => {
    respondWith('{"message":"Too many requests"}', 429);
    const err = await refreshSocialToken(socialCredentials()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KiroHttpError);
    expect(err).not.toBeInstanceOf(RefreshTokenInvalidError);
    expect((err as KiroHttpError).status).toBe(429);
    expect((err as KiroHttpError).message).toBe('Rate limited');
  });

  it('does not call a 400 without the invalid_grant pair a dead token', async () => {
    for (const body of [
      JSON.stringify({ error: 'invalid_request' }),
      JSON.stringify({ error_description: 'Invalid refresh token provided' }),
      JSON.stringify({ error: 'invalid_grant', error_description: 'something else' }),
    ]) {
      captured = [];
      respondWith(body, 400);
      const err = await refreshSocialToken(socialCredentials()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(KiroHttpError);
      expect(err).not.toBeInstanceOf(RefreshTokenInvalidError);
    }
  });

  it('keeps the upstream body out of the error message, in the structured field only', async () => {
    respondWith('{"message":"internal detail of the auth service"}', 503);
    const err = (await refreshSocialToken(socialCredentials()).catch(
      (e: unknown) => e,
    )) as KiroHttpError;
    expect(err.message).not.toContain('internal detail');
    expect(err.upstreamBody).toContain('internal detail');
  });

  it('leaves the OIDC 401 verdict alone: there it means a bad device registration', async () => {
    // The two services disagree on what a 401 means, so the branches must stay apart.
    respondWith('{"error":"invalid_client"}', 401);
    const err = await refreshToken(
      { refreshToken: 'r', clientId: 'c', clientSecret: 's', region: 'us-east-1' },
      config,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KiroHttpError);
    expect(err).not.toBeInstanceOf(RefreshTokenInvalidError);
  });

  it('never puts the refresh token itself in an error', async () => {
    for (const status of [400, 401, 429, 503]) {
      captured = [];
      respondWith(status === 400 ? INVALID_BODY : '{"message":"nope"}', status);
      const err = (await refreshSocialToken(socialCredentials()).catch((e: unknown) => e)) as Error;
      expect(err.message).not.toContain('social-refresh-token');
    }
  });
});

describe('refreshCredential branches by credential kind', () => {
  it('sends a social credential to the Kiro auth service', async () => {
    respondWith({ accessToken: 'fresh' });
    await refreshCredential(socialCredentials(), config);
    expect(captured[0].url).toContain('prod.us-east-1.auth.desktop.kiro.dev');
  });

  it('sends an OIDC credential to AWS SSO OIDC', async () => {
    respondWith({ accessToken: 'fresh', expiresIn: 3600 });
    await refreshCredential(
      { refreshToken: 'r', clientId: 'c', clientSecret: 's', region: 'us-east-1' },
      config,
    );
    expect(captured[0].url).toBe('https://oidc.us-east-1.amazonaws.com/token');
    expect(captured[0].body).toMatchObject({ clientId: 'c', grantType: 'refresh_token' });
  });

  it('refuses to send a social credential down the OIDC path at all', async () => {
    // The trap this guards: a social credential has no clientId, so an OIDC CreateToken
    // would fail and (in the pool) cool the account down for ever.
    respondWith({ accessToken: 'fresh' });
    await expect(refreshToken(socialCredentials(), config)).rejects.toThrow(
      /must be refreshed by refreshSocialToken/,
    );
    expect(captured).toEqual([]);
  });
});

describe('socialRefreshTokenOf', () => {
  it('answers only for a social credential with a token', () => {
    expect(socialRefreshTokenOf(socialCredentials())).toBe('social-refresh-token');
    expect(socialRefreshTokenOf(socialCredentials({ refreshToken: '' }))).toBeUndefined();
    expect(socialRefreshTokenOf(socialCredentials({ refreshToken: undefined }))).toBeUndefined();
    expect(socialRefreshTokenOf({ refreshToken: 'r', clientId: 'c' })).toBeUndefined();
    expect(socialRefreshTokenOf({ authMethod: 'idc', refreshToken: 'r' })).toBeUndefined();
    expect(socialRefreshTokenOf({ authMethod: 'api-key', kiroApiKey: 'k' })).toBeUndefined();
  });
});
