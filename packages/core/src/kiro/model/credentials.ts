import type { Config } from '../../model/config.js';
import { effectiveApiRegion, effectiveAuthRegion } from '../../model/config.js';

/**
 * How a credential proves who it is, which decides how (and whether) it is refreshed.
 *
 * - `idc` — AWS SSO OIDC (Builder ID, IAM Identity Center, device code flow). The default:
 *   a credential written before this field existed is one of these.
 * - `api-key` — a Kiro API key. There is nothing to refresh; the key itself is the bearer.
 * - `social` — a GitHub / Google sign-in. Refreshed, but by Kiro's own auth service instead of
 *   AWS SSO OIDC, and without a device registration (see `socialRefreshTokenOf`).
 */
export type KiroAuthMethod = 'idc' | 'api-key' | 'social';

/**
 * Kiro 凭据（device code flow / AWS SSO OIDC，或 Kiro API Key）。
 *
 * 这是运行期内存中的凭据对象，加载自 kiro-cli 的本地 SQLite 数据库。
 * `clientId` / `clientSecret` 来自 kiro-cli 设备注册（`auth_kv` 表的
 * `*:device-registration` key），是 AWS SSO OIDC `CreateToken` API 调用
 * 必需的参数——即使是 Builder ID 登录，底层也走同一套 OIDC 流程。
 *
 * `authMethod: 'api-key'` 的凭据只有 `kiroApiKey`：没有 refresh token、没有设备注册，
 * 也没有有效期，所以**一切过期判断之前**就要分流（真相源 `apiKeyOf`，`token-manager.ts`）。
 *
 * `authMethod: 'social'`（GitHub / Google 登录）有 refresh token 但**没有**设备注册：刷新走
 * Kiro 自己的 auth service，不是 AWS SSO OIDC，所以不能要求 `clientId` / `clientSecret`
 * （真相源 `socialRefreshTokenOf`）。
 */
export interface KiroCredentials {
  /** 缺省（旧凭据、设备码登录）等于 `idc`。 */
  authMethod?: KiroAuthMethod;
  accessToken?: string;
  refreshToken?: string;
  /** `authMethod: 'api-key'` 时的 bearer，本身就是长期凭据，不刷新。 */
  kiroApiKey?: string;
  profileArn?: string;
  expiresAt?: string;
  clientId?: string;
  clientSecret?: string;
  region?: string;
  authRegion?: string;
  apiRegion?: string;
}

/**
 * The bearer of an API-key credential, or undefined for every other kind. **The** discriminator
 * for this credential kind; every caller must ask here instead of reading `authMethod` itself.
 *
 * ⚠ Must be consulted **before** any expiry test. An API key has no `expiresAt`, and
 * `isTokenExpired` answers `true` for a credential without one — so an API-key credential that
 * reached the refresh path at all would try an OIDC `CreateToken` it has no clientId for and
 * cool the account down for ever. There is nothing to refresh: the key *is* the long-lived
 * credential (see `SingleTokenManager.acquireContext` / `forceRefreshToken`).
 */
export function apiKeyOf(cred: KiroCredentials): string | undefined {
  if (cred.authMethod !== 'api-key') return undefined;
  const key = cred.kiroApiKey;
  return key && key.length > 0 ? key : undefined;
}

/**
 * The refresh token of a social (GitHub / Google) credential, or undefined for every other kind.
 * **The** discriminator for this credential kind; every caller must ask here instead of reading
 * `authMethod` itself.
 *
 * ⚠ Must be consulted **before** the AWS SSO OIDC refresh path. A social credential has no
 * device registration, so an OIDC `CreateToken` would fail on the missing `clientId` and cool
 * the account down for ever — the same trap API keys fall into (`apiKeyOf`). It is refreshed
 * against Kiro's own auth service instead (`refreshSocialToken` in `token-manager.ts`).
 */
export function socialRefreshTokenOf(cred: KiroCredentials): string | undefined {
  if (cred.authMethod !== 'social') return undefined;
  const token = cred.refreshToken;
  return token && token.length > 0 ? token : undefined;
}

/**
 * 获取有效的 Auth Region（用于 Token 刷新）
 * 优先级：凭据.authRegion > 凭据.region > config.authRegion > config.region
 */
export function credentialEffectiveAuthRegion(cred: KiroCredentials, config: Config): string {
  return cred.authRegion ?? cred.region ?? effectiveAuthRegion(config);
}

/**
 * 获取有效的 API Region（用于 API 请求）
 * 优先级：凭据.apiRegion > config.apiRegion > config.region
 */
export function credentialEffectiveApiRegion(cred: KiroCredentials, config: Config): string {
  return cred.apiRegion ?? effectiveApiRegion(config);
}
