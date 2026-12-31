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
  /**
   * 社交登录凭据第一次刷新成功的时间（ISO）。只有社交凭据会写。
   *
   * 用途只有一个：决定刷新收到 401 时算不算「refresh token 永久失效」。社交刷新的 wire 没有抓包
   * 证据，一个 401 分不清是 token 被吊销了，还是我们的请求格式不对、上游根本没读到 token。
   * 刷新成功过一次 = 证明这套 wire 对这个账号是通的，之后的 401 才只可能在说 token 本身。
   * 写进凭据而不是内存，是为了重启后不重置——否则被吊销的 token 每次重启后又会反复冷却。
   * 负责人 2027-01-01 定（PR #20 review）。
   */
  socialRefreshVerifiedAt?: string;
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
  if (!isSocialCredential(cred)) return undefined;
  const token = cred.refreshToken;
  return token && token.length > 0 ? token : undefined;
}

/**
 * Whether the credential is a social (GitHub / Google) sign-in, token or not. The kind alone, for
 * decisions that do not need the refresh token (the API region below); a refresh asks
 * `socialRefreshTokenOf`, which also proves there is a token to send.
 */
export function isSocialCredential(cred: KiroCredentials): boolean {
  return cred.authMethod === 'social';
}

/** The region of a CodeWhisperer profile ARN (`arn:aws:codewhisperer:<region>:…`), if it has one. */
function profileArnRegion(arn: string | undefined): string | undefined {
  const region = arn?.split(':')[3];
  return region && region.length > 0 ? region : undefined;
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
 *
 * 社交登录凭据例外：没有 `apiRegion` 时**不**回落到网关自己的 region，而是用它 profile ARN 的
 * region，再不行就 us-east-1。社交账号共享的那个 profile 在 us-east-1；回落到网关 region 的话，
 * 部署在 eu-central-1 的网关会把对话发到 `runtime.eu-central-1.kiro.dev`。这里是所有调用路径的
 * 交汇点，所以连「accessToken 没过期 + 自带 profileArn、刷新和 profile 发现都不跑」的凭据也覆盖到。
 */
export function credentialEffectiveApiRegion(cred: KiroCredentials, config: Config): string {
  // `!= null`, the exact test `??` made before: other kinds must resolve as they always did.
  if (cred.apiRegion != null) return cred.apiRegion;
  if (isSocialCredential(cred)) return profileArnRegion(cred.profileArn) ?? 'us-east-1';
  return effectiveApiRegion(config);
}
