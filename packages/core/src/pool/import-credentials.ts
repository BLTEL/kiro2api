/**
 * Parse credentials pasted into the admin page.
 *
 * Accepted shapes (one paste may hold several, as a JSON array or as JSON
 * objects pasted back to back):
 *
 * - kiro.rs `credentials.json` entries and similar camelCase exports:
 *   `{ refreshToken, clientId, clientSecret, region?, profileArn?, ... }`,
 *   optionally nested as `{ credentials: {...} }` or `{ accounts: [...] }`.
 * - kiro-cli SQLite values (snake_case): the token row
 *   `{ access_token, refresh_token, expires_at, region, start_url }` plus the
 *   device-registration row `{ client_id, client_secret }`.
 * - Kiro IDE `~/.aws/sso/cache` files: `kiro-auth-token.json` plus the
 *   `<clientIdHash>.json` registration file.
 *
 * - A Kiro API key: `{ kiroApiKey }` (also `apiKey` / `kiro_api_key` / `api_key`). It is its
 *   own bearer, so it needs no refresh token and no client registration.
 *
 * A registration-only object (client id/secret, no refresh token) is merged
 * into the token objects that lack one.
 *
 * - A social login (GitHub / Google): `{ refreshToken, authMethod: 'social' }`, or any
 *   credential whose `provider` is google / github. Refreshed by Kiro's own auth service
 *   instead of AWS SSO OIDC, so it comes **without** a client registration — missing
 *   clientId / clientSecret is not an error for this kind.
 *
 * Rejected with an error naming the reason: external identity providers (Entra
 * ID / Okta — the refresh would send the refresh token to an address taken from
 * the credential). An external one is told by its `authMethod`, or by a
 * `tokenEndpoint` whose host is not AWS SSO OIDC; never by `provider`, since
 * Identity Center may use Okta / Entra as its identity source. Everything else
 * is one kind, an AWS SSO OIDC credential (Builder
 * ID, IAM Identity Center) refreshed with clientId / clientSecret: `authMethod`
 * absent, `idc` / `builder-id` / `iam` in any spelling, or a value not known
 * here (other exporters may spell it their own way).
 */

import type { KiroCredentials } from '../kiro/model/credentials.js';
import type { NewAccount } from './account-pool.js';
import { isBuilderIdStartUrl } from './profiles.js';

export interface ParsedImport {
  accounts: NewAccount[];
  errors: string[];
}

type Flat = Record<string, unknown>;

export function parseImport(text: string, name?: string): ParsedImport {
  const values = parseJsonValues(text);
  const flats: Flat[] = [];
  for (const v of values) collect(v, flats);

  const errors: string[] = [];
  // API keys are their own bearer, so they come without a refresh token and are read first.
  const apiKeys = flats.filter((f) => !str(f.refreshToken) && apiKeyField(f));
  const accounts: NewAccount[] = apiKeys.map((f) => ({
    name: apiKeys.length > 1 ? str(f.name) : (name ?? str(f.name) ?? str(f.email)),
    source: 'api-key' as const,
    credentials: {
      authMethod: 'api-key' as const,
      kiroApiKey: apiKeyField(f),
      region: str(f.region),
      apiRegion: str(f.apiRegion),
      profileArn: str(f.profileArn),
    },
  }));

  const tokens = flats.filter((f) => str(f.refreshToken));
  const registrations = flats.filter(
    (f) => !str(f.refreshToken) && !apiKeyField(f) && str(f.clientId) && str(f.clientSecret),
  );
  if (tokens.length === 0) {
    if (accounts.length > 0) return { accounts, errors };
    errors.push('no refreshToken / refresh_token field found in the pasted text');
    return { accounts: [], errors };
  }

  tokens.forEach((t, i) => {
    const label = tokens.length > 1 ? `entry ${i + 1}` : 'credential';
    const reg = !str(t.clientId) && registrations.length === 1 ? registrations[0] : undefined;
    const merged: Flat = reg
      ? { ...reg, ...t, clientId: reg.clientId, clientSecret: reg.clientSecret }
      : t;

    const kind = credentialKind(merged);
    if (kind === 'external-idp') {
      errors.push(
        `${label}: external identity provider (Entra ID / Okta) accounts are not supported; use Builder ID or IAM Identity Center`,
      );
      return;
    }
    const clientId = str(merged.clientId);
    const clientSecret = str(merged.clientSecret);
    // A social credential is refreshed without a device registration, so it has no
    // clientId / clientSecret to miss (see `socialRefreshTokenOf`).
    if (kind !== 'social' && (!clientId || !clientSecret)) {
      errors.push(`${label}: missing clientId / clientSecret (paste the device registration too)`);
      return;
    }
    const startUrl = str(merged.startUrl);
    const region = str(merged.region);
    const credentials: KiroCredentials =
      kind === 'social'
        ? {
            authMethod: 'social',
            refreshToken: str(merged.refreshToken),
            accessToken: str(merged.accessToken),
            expiresAt: normalizeExpiry(merged.expiresAt),
            region,
            apiRegion: str(merged.apiRegion),
            profileArn: str(merged.profileArn),
          }
        : {
            refreshToken: str(merged.refreshToken),
            accessToken: str(merged.accessToken),
            expiresAt: normalizeExpiry(merged.expiresAt),
            clientId,
            clientSecret,
            region,
            authRegion: str(merged.authRegion),
            apiRegion: str(merged.apiRegion),
            profileArn: str(merged.profileArn),
          };
    accounts.push({
      name:
        tokens.length > 1
          ? (str(merged.name) ?? str(merged.email) ?? undefined)
          : (name ?? str(merged.name) ?? str(merged.email)),
      source: kind === 'social' ? 'social' : 'import',
      // A social account has no organisation, so no Start URL either.
      startUrl:
        kind !== 'social' && startUrl && !isBuilderIdStartUrl(startUrl) ? startUrl : undefined,
      credentials,
    });
  });
  return { accounts, errors };
}

/**
 * The Kiro API key in a pasted object, under any of the spellings exporters use
 * (`camelize` has already turned `kiro_api_key` and `api_key` into these).
 */
function apiKeyField(f: Flat): string | undefined {
  return str(f.kiroApiKey) ?? str(f.apiKey);
}

const SOCIAL_PROVIDERS = new Set(['google', 'github']);
/** `authMethod` labels of an enterprise identity provider signed in to directly. */
const EXTERNAL_IDP_METHODS = new Set([
  'external',
  'externalidp',
  'entra',
  'entraid',
  'azuread',
  'okta',
]);

type CredentialKind = 'oidc' | 'social' | 'external-idp';

/** Host of the AWS SSO OIDC token service of a region. */
const AWS_OIDC_HOST = /^oidc\.[a-z]{2}(?:-gov)?-[a-z]+-\d\.amazonaws\.com$/;

function credentialKind(f: Flat): CredentialKind {
  const method = canonical(f.authMethod);
  // An explicit `authMethod: social` is the exporter saying so outright.
  if (method === 'social') return 'social';
  // `provider` alone is only a hint: Identity Center may sit on an external identity source,
  // Google Workspace among them. A credential carrying a device registration is refreshed by
  // AWS SSO OIDC, so it stays OIDC — filing it as social would strip the registration, send an
  // AWS refresh token to the Kiro auth service, and disable the account on the 401.
  const registered = Boolean(str(f.clientId) && str(f.clientSecret));
  if (!registered && SOCIAL_PROVIDERS.has(canonical(f.provider))) return 'social';
  // `provider` does not count here: Identity Center may sit on Okta / Entra as identity source.
  if (EXTERNAL_IDP_METHODS.has(method)) return 'external-idp';
  const endpoint = str(f.tokenEndpoint);
  if (endpoint && !isAwsOidcEndpoint(endpoint)) return 'external-idp';
  // idc / builder-id / iam, none, or one not known here: clientId / clientSecret decide.
  return 'oidc';
}

/** Whether a token endpoint is AWS SSO OIDC, judged by the host of the parsed URL. */
function isAwsOidcEndpoint(endpoint: string): boolean {
  try {
    return AWS_OIDC_HOST.test(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

/** Lower case without separators, so `builder-id`, `builder_id` and `BuilderId` read the same. */
function canonical(v: unknown): string {
  return (str(v) ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function parseJsonValues(text: string): unknown[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    return [JSON.parse(trimmed)];
  } catch {
    // Several objects pasted one after another: `{...}\n{...}`.
    try {
      return [JSON.parse(`[${trimmed.replace(/}\s*,?\s*{/g, '},{')}]`)];
    } catch {
      throw new Error('pasted text is not valid JSON');
    }
  }
}

function collect(v: unknown, out: Flat[]): void {
  if (Array.isArray(v)) {
    for (const item of v) collect(item, out);
    return;
  }
  if (!v || typeof v !== 'object') return;
  const obj = camelize(v as Record<string, unknown>);
  if (Array.isArray(obj.accounts)) {
    collect(obj.accounts, out);
    return;
  }
  const inner = obj.credentials;
  if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
    const { credentials: _drop, ...outer } = obj;
    out.push({ ...outer, ...camelize(inner as Record<string, unknown>) });
    return;
  }
  out.push(obj);
}

function camelize(o: Record<string, unknown>): Flat {
  const out: Flat = {};
  for (const [k, val] of Object.entries(o)) {
    out[k.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase())] = val;
  }
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function normalizeExpiry(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  }
  const s = str(v);
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}
