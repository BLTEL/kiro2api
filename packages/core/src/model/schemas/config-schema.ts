/**
 * Zod schema for environment-variable configuration.
 *
 * This schema is the declarative counterpart to the hand-written validators
 * in `src/model/config.ts`: it parses a `process.env`-shaped object with
 * `envSchema.safeParse` and maps the result through `envToConfig()`.
 *
 * ## Why split the schema from the config shape
 *
 * The schema describes the **input contract** (`process.env`, all strings,
 * all prefixed `KIRO2CLAUDE_*`). The `Config` interface describes the **consumer
 * contract** (camelCase business fields). Keeping them separate means the
 * env var naming can evolve independently of the business code, and the
 * test coverage here focuses on parsing/validation rather than shape
 * translation.
 *
 * ## Error message compatibility
 *
 * The schema must emit the exact error strings that the unit tests assert on
 * (e.g. `/KIRO2CLAUDE_API_KEY is required/`). All `ctx.addIssue` calls below
 * use the same phrasing as the hand-written `Error`s in `config.ts`, so a
 * thin `zodIssueToMessage()` adapter can emit the same messages by reading
 * `issue.message` unchanged.
 */

import { z } from 'zod';
import type { Config } from '../config.js';

/**
 * GPT-5.6 系列 context window 的默认值 = 上游 `contextUsagePercentage` 的分母(= `ListAvailableModels`
 * 给 GPT 的 `maxInputTokens`);漂移史与测法见踩坑「GPT context window 随上游漂移」。
 *
 * ★ 单一真相源:`KIRO2CLAUDE_GPT_CONTEXT_WINDOW` 的 schema 默认值、`converter.ts` 的
 * 模块单例初值、`index.ts` 判断「是否被覆盖」的基准,三者必须是同一个数。此前 schema
 * 与 converter 各写一份字面量,只改其一就会让启动告警要么恒响、要么永久静默。
 */
export const DEFAULT_GPT_CONTEXT_WINDOW = 922_000;

/**
 * 请求体上限默认值(MB)。`KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB` 的 schema 默认值与模型路由在 deps
 * 没带 `bodyLimit` 时的回退值(`routes/claude.ts` `DEFAULT_BODY_LIMIT_BYTES`)共用这一个数。
 */
export const DEFAULT_REQUEST_BODY_LIMIT_MB = 50;

/**
 * 下游模拟缓存的两个默认值(`claude/cache-sim/meter.ts`)。放在这里而不是 meter.ts:
 * `model/` 在依赖方向上位于 `claude/` 之前,schema 不能反向 import 它(同
 * `DEFAULT_GPT_CONTEXT_WINDOW` 的处理)。
 *
 * floor 3600:客户端声明 5 分钟的条目也按 1 小时有效,下游在 5 分钟外继续命中。
 */
export const DEFAULT_CACHE_SIM_TTL_FLOOR_S = 3600;
export const DEFAULT_CACHE_SIM_MAX_ENTRIES = 100_000;
/** `fixed_ratio` 模式下算作缓存读的那一份(参考实现的实际比例)。 */
export const DEFAULT_CACHE_SIM_READ_RATIO = 0.8;

// ============================================================================
// Field-level parsers
// ============================================================================

/**
 * Required non-empty string: trims, then rejects empty. Matches the behavior
 * of the hand-written `requiredString(name, value)` in config.ts.
 *
 * Note: the error message is identical across `required_error`,
 * `invalid_type_error`, and the refine message so the test suite —
 * which asserts `/${name} is required/` via regex — matches regardless of
 * which branch triggered the failure (missing, wrong type, or empty).
 */
function requiredString(name: string) {
  const msg = `${name} is required (non-empty)`;
  return z
    .string({
      required_error: msg,
      invalid_type_error: msg,
    })
    .refine((v) => v.trim().length > 0, { message: msg });
}

/**
 * Optional string: treats empty string the same as `undefined`. Matches
 * `optionalString(value)` in config.ts — the project convention is "unset
 * env var" and "empty string env var" should be equivalent.
 */
function optionalString(): z.ZodEffects<z.ZodOptional<z.ZodString>, string | undefined, unknown> {
  return z
    .string()
    .optional()
    .transform((v) => (v == null || v === '' ? undefined : v));
}

/**
 * Integer field with optional range check. Matches `parseIntOrDefault(name,
 * value, default)` in config.ts, including the "stringify round-trip" that
 * rejects `"3.0"` or `"3abc"`.
 */
function intField(
  name: string,
  defaultValue: number,
  range?: { min: number; max: number },
): z.ZodEffects<z.ZodOptional<z.ZodString>, number, unknown> {
  return z
    .string()
    .optional()
    .transform((raw, ctx): number => {
      if (raw == null || raw === '') return defaultValue;
      const n = Number.parseInt(raw, 10);
      if (Number.isNaN(n) || String(n) !== raw.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${name} must be an integer, got: ${raw}`,
        });
        return z.NEVER;
      }
      if (range && (n < range.min || n > range.max)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${name} out of range (${range.min}-${range.max}): ${n}`,
        });
        return z.NEVER;
      }
      return n;
    });
}

/**
 * Floating-point field with a range check. Unlike {@link intField} it accepts `"0.8"` and `"1"`
 * alike; the range is inclusive on both ends.
 */
function numberField(
  name: string,
  defaultValue: number,
  range: { min: number; max: number },
): z.ZodEffects<z.ZodOptional<z.ZodString>, number, unknown> {
  return z
    .string()
    .optional()
    .transform((raw, ctx): number => {
      if (raw == null || raw === '') return defaultValue;
      const n = Number(raw.trim());
      if (!Number.isFinite(n)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${name} must be a number, got: ${raw}`,
        });
        return z.NEVER;
      }
      if (n < range.min || n > range.max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${name} out of range (${range.min}-${range.max}): ${n}`,
        });
        return z.NEVER;
      }
      return n;
    });
}

/**
 * Boolean field accepting `1/true/yes/on` and `0/false/no/off` (case-
 * insensitive). Matches `parseBool(value, default)` in config.ts — this is
 * intentionally wider than `z.coerce.boolean()` because the existing
 * config.ts convention accepts these casual aliases and operators rely on them.
 */
function boolField(
  defaultValue: boolean,
): z.ZodEffects<z.ZodOptional<z.ZodString>, boolean, unknown> {
  return z
    .string()
    .optional()
    .transform((raw, ctx): boolean => {
      if (raw == null || raw === '') return defaultValue;
      const lower = raw.toLowerCase();
      if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on') return true;
      if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid boolean value: ${raw}`,
      });
      return z.NEVER;
    });
}

/**
 * Enum field. Matches the hand-written
 * `KIRO2CLAUDE_COUNT_TOKENS_AUTH_TYPE must be 'x-api-key' or 'bearer', got: ...`
 * style error message.
 */
function enumField<const T extends readonly [string, ...string[]]>(
  name: string,
  values: T,
  defaultValue: T[number],
): z.ZodEffects<z.ZodOptional<z.ZodString>, T[number], unknown> {
  const allowedList = values.map((v) => `'${v}'`).join(' or ');
  return z
    .string()
    .optional()
    .transform((raw, ctx): T[number] => {
      const actual = raw ?? defaultValue;
      if (!(values as readonly string[]).includes(actual)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${name} must be ${allowedList}, got: ${actual}`,
        });
        return z.NEVER;
      }
      return actual as T[number];
    });
}

/** String with a literal default when unset. */
function stringWithDefault(
  defaultValue: string,
): z.ZodEffects<z.ZodOptional<z.ZodString>, string, unknown> {
  return z
    .string()
    .optional()
    .transform((v) => (v == null || v === '' ? defaultValue : v));
}

// ============================================================================
// Environment schema (input shape: process.env)
// ============================================================================

/**
 * Zod schema that parses a `process.env`-shaped object into a strongly-typed
 * intermediate form. Unknown keys are ignored (zod default); unrecognized
 * `KIRO2CLAUDE_*` vars don't break the parse, they just get dropped.
 */
export const envSchema = z.object({
  KIRO2CLAUDE_HOST: stringWithDefault('127.0.0.1'),
  KIRO2CLAUDE_PORT: intField('KIRO2CLAUDE_PORT', 8080, { min: 1, max: 65535 }),
  // 请求体上限(MB),超出回 413。Fastify 实例与模型路由共用;默认 50 = 可配置之前写死的值。
  KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB: intField(
    'KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB',
    DEFAULT_REQUEST_BODY_LIMIT_MB,
    { min: 1, max: 200 },
  ),
  KIRO2CLAUDE_REGION: stringWithDefault('us-east-1'),
  KIRO2CLAUDE_AUTH_REGION: optionalString(),
  KIRO2CLAUDE_API_REGION: optionalString(),
  KIRO2CLAUDE_API_KEY: requiredString('KIRO2CLAUDE_API_KEY'),
  KIRO2CLAUDE_COUNT_TOKENS_API_URL: optionalString(),
  KIRO2CLAUDE_COUNT_TOKENS_API_KEY: optionalString(),
  KIRO2CLAUDE_COUNT_TOKENS_AUTH_TYPE: enumField(
    'KIRO2CLAUDE_COUNT_TOKENS_AUTH_TYPE',
    ['x-api-key', 'bearer'] as const,
    'x-api-key',
  ),
  KIRO2CLAUDE_SQLITE_DB_PATH: optionalString(),
  // Account pool + admin panel. Either one enables pool mode (see Config.adminKey).
  KIRO2CLAUDE_ADMIN_KEY: optionalString(),
  KIRO2CLAUDE_ACCOUNTS_FILE: optionalString(),
  // Request log behind /admin: SQLite file (default requests.db next to the accounts file)
  // and retention in days (0 = off).
  KIRO2CLAUDE_REQUEST_LOG_FILE: optionalString(),
  // Client keys besides KIRO2CLAUDE_API_KEY (pool mode with an admin key only): JSON file,
  // default client-keys.json next to the accounts file.
  KIRO2CLAUDE_CLIENT_KEYS_FILE: optionalString(),
  // 下游模拟缓存(claude/cache-sim):让下游在 usage 里看到缓存读写,只作用于 Claude
  // Messages 两个端点。改的是下游账单,默认 off;off 时 wire 上的字节与没有这个功能时
  // 完全一样。`prefix` = 按客户端请求里的 `cache_control` 真的算(有账本、分域、会过期);
  // `fixed_ratio` = 不看 cache_control、不用账本,按固定比例合成。
  // 见 Config.cacheSimMode 与踩坑「下游模拟缓存」。
  KIRO2CLAUDE_CACHE_SIM_MODE: enumField(
    'KIRO2CLAUDE_CACHE_SIM_MODE',
    ['off', 'prefix', 'fixed_ratio'] as const,
    'off',
  ),
  // `fixed_ratio` 模式下「input 之外的部分」算作缓存读的比例,其余算缓存写。只对
  // fixed_ratio 生效,prefix 不看它。
  KIRO2CLAUDE_CACHE_SIM_READ_RATIO: numberField(
    'KIRO2CLAUDE_CACHE_SIM_READ_RATIO',
    DEFAULT_CACHE_SIM_READ_RATIO,
    { min: 0, max: 1 },
  ),
  // 缓存条目有效期的下限(秒):实际有效期 = max(客户端声明的 TTL, 本值)。默认 3600,
  // 即客户端声明 5 分钟的也按 1 小时算;0 = 完全按客户端声明。
  KIRO2CLAUDE_CACHE_SIM_TTL_FLOOR_S: intField(
    'KIRO2CLAUDE_CACHE_SIM_TTL_FLOOR_S',
    DEFAULT_CACHE_SIM_TTL_FLOOR_S,
    { min: 0, max: 3600 },
  ),
  // 模拟缓存账本文件,默认是 accounts 文件同目录的 `cache-sim.json`。只存哈希、token 数
  // 和过期时间,不存请求内容。
  KIRO2CLAUDE_CACHE_SIM_FILE: optionalString(),
  // 账本条目数上限,超出时按最后命中时间淘汰。
  KIRO2CLAUDE_CACHE_SIM_MAX_ENTRIES: intField(
    'KIRO2CLAUDE_CACHE_SIM_MAX_ENTRIES',
    DEFAULT_CACHE_SIM_MAX_ENTRIES,
    { min: 1, max: 10_000_000 },
  ),
  KIRO2CLAUDE_REQUEST_LOG_DAYS: intField('KIRO2CLAUDE_REQUEST_LOG_DAYS', 30, { min: 0, max: 3650 }),
  // 号池调度(见 pool/account-pool.ts 头注释):限速等、不换号;只有额度 / 凭据问题才换号。
  // 单账号在途上限:只影响新会话 / 新 subagent 的落点;0 = 不限。
  KIRO2CLAUDE_POOL_MAX_INFLIGHT: intField('KIRO2CLAUDE_POOL_MAX_INFLIGHT', 4, {
    min: 0,
    max: 1000,
  }),
  // 一个请求因上游限速在网关里原号等待重试的总时长上限(毫秒);0 = 不等,限速直接回给客户端。
  KIRO2CLAUDE_POOL_THROTTLE_WAIT_MS: intField('KIRO2CLAUDE_POOL_THROTTLE_WAIT_MS', 45_000, {
    min: 0,
    max: 300_000,
  }),
  // 限速退避每步上限(秒):2 → 4 → 8 → …,±25% 抖动;上游给了 Retry-After 时以它为准(封顶 3600)。
  KIRO2CLAUDE_POOL_BACKOFF_MAX_S: intField('KIRO2CLAUDE_POOL_BACKOFF_MAX_S', 15, {
    min: 1,
    max: 3600,
  }),
  // 上游偶发返回「200 OK + 零内容帧」的空流(silent failure)。pre-commit 阶段
  // 检测到后,网关对**同一请求**最多重发这么多次来透明吸收瞬时空流(实测多数
  // 重试即恢复)。默认 2;0 = 关闭重试,退回纯转发(立即回 503 overloaded_error)。
  KIRO2CLAUDE_EMPTY_STREAM_RETRIES: intField('KIRO2CLAUDE_EMPTY_STREAM_RETRIES', 2, {
    min: 0,
    max: 5,
  }),
  // 诊断用:设为一个目录路径后,每次检测到空流就把**原始 Claude 请求体**追加
  // 写到该目录下的 JSONL,用于事后定位「确定性空流」的根因。留空(默认)= 不抓包。
  KIRO2CLAUDE_CAPTURE_EMPTY_DIR: optionalString(),
  KIRO2CLAUDE_EXTRACT_THINKING: boolField(true),
  KIRO2CLAUDE_IDENTITY_OVERRIDE: boolField(false),
  KIRO2CLAUDE_REJECT_UNSUPPORTED_DOCUMENTS: boolField(true),
  // Tool `description` 最大长度(code points),超出则截断并 warn。**不是**单
  // description 的 Kiro 上限——单个 description 即便极大上游仍照收(200 OK);真限制
  // 是 context window(多 tool + history + system 总量撑爆窗口 → 400 "Context
  // window is full")。默认 32768(32K):覆盖已知最大的合法工具(Workflow)且留有充足
  // 余量,兜住畸形超大 description 独吞 context。设更小更省 token,设更大放宽。
  KIRO2CLAUDE_TOOL_DESCRIPTION_MAX_LEN: intField('KIRO2CLAUDE_TOOL_DESCRIPTION_MAX_LEN', 32_768, {
    min: 1,
    max: 1_000_000,
  }),
  // GPT-5.6 系列(sol/terra/luna)的 context window,单位 token。网关用它把上游
  // contextUsagePercentage 反推成 usage.input_tokens,写错了 token 数整体缩放、后果直通
  // 计费。须与上游给该账号的 GPT `maxInputTokens` 一致,还停在 272K 的账号设回 272000。
  // 详见 Config.gptContextWindow 与踩坑「GPT context window 随上游漂移」。
  KIRO2CLAUDE_GPT_CONTEXT_WINDOW: intField(
    'KIRO2CLAUDE_GPT_CONTEXT_WINDOW',
    DEFAULT_GPT_CONTEXT_WINDOW,
    { min: 1, max: 10_000_000 },
  ),
  // 客户端断连时是否主动 abort 上游请求(而非 drain 到 EOF 如实计费)。默认 false。
  // 实测:Kiro 对客户端 TCP 断会停止生成计费,但网关默认 drain 到 EOF、维持上游
  // 连接,导致断连仍全额计费(断连常发生在生成中途,drain 会把断连点之后未生成的
  // 部分也一并计上)。开启后断连即 abort 上游 socket,省下断连点之后的 credit;
  // 代价:拿不到尾帧 Metering,per-request 计费记账会偏低。高危,默认关。
  KIRO2CLAUDE_ABORT_UPSTREAM_ON_DISCONNECT: boolField(false),
  // 上游 HTTPS 连接池最大并发 socket 数。默认 100。SSE 是长连接(一个流全程占住
  // 一个 socket),所以这实际是「最大并发上游会话数」,不是瞬时并发。超出后在
  // Node Agent 队列里**静默排队**(无日志、不计重试预算,却计入 axios 720s timeout)。
  // ⚠ 调大不提高上游额度——真正的墙是 429(网关不重试、原样透传);仅在确认瓶颈
  // 是本地排队时才放宽。范围 1..1000。详见 Config.upstreamMaxSockets。
  KIRO2CLAUDE_UPSTREAM_MAX_SOCKETS: intField('KIRO2CLAUDE_UPSTREAM_MAX_SOCKETS', 100, {
    min: 1,
    max: 1000,
  }),
  // 泄漏工具调用文本救援:上游偶发把模型的工具调用当纯文本发下来。开启后
  // 响应侧把泄漏块解析回真 tool_use、请求侧剥掉历史里的泄漏块(去污染)。
  // 详见 Config.toolCallTextRescue 与 claude/tool-call-text.ts。
  KIRO2CLAUDE_TOOL_CALL_TEXT_RESCUE: boolField(true),
  KIRO2CLAUDE_AUTO_CAPTURE_PROFILE: boolField(false),
  KIRO2CLAUDE_CLI_BIN: optionalString(),
  KIRO2CLAUDE_REQUIRE_CLI_VERSION: boolField(false),
  KIRO2CLAUDE_LOGIN_START_URL: optionalString(),
  KIRO2CLAUDE_LOGIN_REGION: optionalString(),
  KIRO2CLAUDE_LOGIN_LICENSE: stringWithDefault('pro'),
  KIRO2CLAUDE_LOGIN_TIMEOUT_MS: intField('KIRO2CLAUDE_LOGIN_TIMEOUT_MS', 600_000),
  // 插件扫描根(其下 node_modules 第一层);镜像设为 /app,未设 = core 包所在目录。见 index.ts resolvePluginRoot。
  KIRO2CLAUDE_PLUGIN_ROOT: optionalString(),
  // KIRO2CLAUDE_CLIENT_PROFILE_PATH 故意不在这里:auto-capture 运行期改写它并刷新画像缓存
  // (kiro/auto-capture.ts),启动期校验一次的 config 表达不了。
  // Plugin-specific env vars are intentionally NOT validated here. Plugins
  // read `ctx.env` directly via the @kiro2claude/plugin-api contract, so the
  // schema only covers core gateway flags. See docs/PLUGIN-DEVELOPMENT.md.
});

/** Inferred type: the post-parse env shape. */
export type ParsedEnv = z.infer<typeof envSchema>;

// ============================================================================
// Env → Config shape mapping
// ============================================================================

/**
 * Translate the parsed env object into the consumer-facing `Config` shape.
 *
 * Kept as a pure function so callers can read it, test it, and reason about
 * it without pulling in zod machinery.
 */
export function envToConfig(env: ParsedEnv): Config {
  return {
    host: env.KIRO2CLAUDE_HOST,
    port: env.KIRO2CLAUDE_PORT,
    requestBodyLimitBytes: env.KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB * 1024 * 1024,
    region: env.KIRO2CLAUDE_REGION,
    authRegion: env.KIRO2CLAUDE_AUTH_REGION,
    apiRegion: env.KIRO2CLAUDE_API_REGION,
    apiKey: env.KIRO2CLAUDE_API_KEY,
    countTokensApiUrl: env.KIRO2CLAUDE_COUNT_TOKENS_API_URL,
    countTokensApiKey: env.KIRO2CLAUDE_COUNT_TOKENS_API_KEY,
    countTokensAuthType: env.KIRO2CLAUDE_COUNT_TOKENS_AUTH_TYPE,
    sqliteDbPath: env.KIRO2CLAUDE_SQLITE_DB_PATH,
    adminKey: env.KIRO2CLAUDE_ADMIN_KEY,
    accountsFile: env.KIRO2CLAUDE_ACCOUNTS_FILE,
    requestLogFile: env.KIRO2CLAUDE_REQUEST_LOG_FILE,
    clientKeysFile: env.KIRO2CLAUDE_CLIENT_KEYS_FILE,
    cacheSimMode: env.KIRO2CLAUDE_CACHE_SIM_MODE,
    cacheSimReadRatio: env.KIRO2CLAUDE_CACHE_SIM_READ_RATIO,
    cacheSimTtlFloorS: env.KIRO2CLAUDE_CACHE_SIM_TTL_FLOOR_S,
    cacheSimFile: env.KIRO2CLAUDE_CACHE_SIM_FILE,
    cacheSimMaxEntries: env.KIRO2CLAUDE_CACHE_SIM_MAX_ENTRIES,
    requestLogDays: env.KIRO2CLAUDE_REQUEST_LOG_DAYS,
    poolMaxInflight: env.KIRO2CLAUDE_POOL_MAX_INFLIGHT,
    poolThrottleWaitMs: env.KIRO2CLAUDE_POOL_THROTTLE_WAIT_MS,
    poolBackoffMaxS: env.KIRO2CLAUDE_POOL_BACKOFF_MAX_S,
    emptyStreamRetries: env.KIRO2CLAUDE_EMPTY_STREAM_RETRIES,
    captureEmptyDir: env.KIRO2CLAUDE_CAPTURE_EMPTY_DIR,
    extractThinking: env.KIRO2CLAUDE_EXTRACT_THINKING,
    identityOverride: env.KIRO2CLAUDE_IDENTITY_OVERRIDE,
    rejectUnsupportedDocuments: env.KIRO2CLAUDE_REJECT_UNSUPPORTED_DOCUMENTS,
    toolDescriptionMaxLen: env.KIRO2CLAUDE_TOOL_DESCRIPTION_MAX_LEN,
    gptContextWindow: env.KIRO2CLAUDE_GPT_CONTEXT_WINDOW,
    abortUpstreamOnDisconnect: env.KIRO2CLAUDE_ABORT_UPSTREAM_ON_DISCONNECT,
    upstreamMaxSockets: env.KIRO2CLAUDE_UPSTREAM_MAX_SOCKETS,
    toolCallTextRescue: env.KIRO2CLAUDE_TOOL_CALL_TEXT_RESCUE,
    autoCaptureProfile: env.KIRO2CLAUDE_AUTO_CAPTURE_PROFILE,
    kiroCliBin: env.KIRO2CLAUDE_CLI_BIN,
    requireCliVersion: env.KIRO2CLAUDE_REQUIRE_CLI_VERSION,
    loginStartUrl: env.KIRO2CLAUDE_LOGIN_START_URL,
    loginRegion: env.KIRO2CLAUDE_LOGIN_REGION,
    loginLicense: env.KIRO2CLAUDE_LOGIN_LICENSE,
    loginTimeoutMs: env.KIRO2CLAUDE_LOGIN_TIMEOUT_MS,
    pluginRoot: env.KIRO2CLAUDE_PLUGIN_ROOT,
  };
}

// ============================================================================
// Issue formatting
// ============================================================================

/**
 * Convert a zod validation error into a single human-readable string that
 * matches the error format the config.ts test suite asserts on.
 *
 * The hand-written validators emit one error at a time via `throw new
 * Error(...)`. zod can report multiple issues in one pass, so we
 * concatenate them with `; ` — but for the vast majority of single-field
 * failures the output is identical to the hand-written config.ts format.
 */
export function formatEnvError(error: z.ZodError): string {
  return error.issues.map((issue) => issue.message).join('; ');
}
