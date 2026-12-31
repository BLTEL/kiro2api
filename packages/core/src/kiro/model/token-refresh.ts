/**
 * AWS SSO OIDC Token 刷新的请求/响应类型。
 *
 * 协议：AWS SSO OIDC `CreateToken`（Smithy 风格），请求/响应体字段都是
 * **camelCase**——snake_case（`client_id` / `refresh_token`）会让 AWS 返回
 * `401 invalid_client`。`test/kiro/model/token-refresh.test.ts` 的契约测试
 * 锁定了 wire 格式，防止回归。
 *
 * 社交登录（GitHub / Google）走的是另一个服务，类型见本文件末尾的
 * `SocialTokenRefresh*`。
 */

/** Token 刷新请求体 */
export interface TokenRefreshRequest {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  grantType: string;
}

/** Token 刷新响应体 */
export interface TokenRefreshResponse {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  profileArn?: string;
}

/**
 * 社交登录（GitHub / Google）刷新的请求体。
 *
 * 和 OIDC 是**两个服务**：这里只发 refresh token，没有设备注册的 clientId / clientSecret，
 * 也没有 `grantType`。字段同样是 camelCase。**来源：参考实现，未抓包验证**（见 PITFALLS
 * 「社交登录凭据的刷新 wire」）。
 */
export interface SocialTokenRefreshRequest {
  refreshToken: string;
}

/**
 * 社交登录刷新的响应体。
 *
 * `accessToken` 必有；`refreshToken` 会轮换，给了就要替换（同一个账号同时放在两个实例里会
 * 互相作废）；`profileArn` 给了就替换，没给落到社交账号共享的那个 ARN。
 */
export interface SocialTokenRefreshResponse {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  profileArn?: string;
}
