import type { PluginLogger } from '@kiro2claude/plugin-api';
import {
  DEFAULT_MODERATION_THRESHOLDS,
  MODERATION_CATEGORIES,
  type ModerationCategory,
} from './moderation.js';

/**
 * Configuration for the security-audit plugin. Every variable is read from
 * `ctx.env` at startup (the host config schema does not know plugin keys).
 * Out-of-range values are logged at warn and fall back to the default below.
 * The API key and the proxy URL (which may contain credentials) are never
 * logged.
 */

export const SECURITY_AUDIT_ENV_PREFIX = 'KIRO2CLAUDE_SECURITY_AUDIT_';

export type AuditMode = 'observe' | 'pre_block';
export type KeywordMode = 'keyword_and_api' | 'keyword_only' | 'api_only';
export type FailMode = 'open' | 'closed';

export const DEFAULT_MODELS: readonly string[] = ['claude-opus-5.5', 'claude-sonnet-5.5'];
export const DEFAULT_REJECT_MESSAGE = 'This request cannot be processed.';
export const DEFAULT_MAX_TEXT_CHARS = 12_000;
export const DEFAULT_CREDENTIAL_SCAN_MIN_INDICATORS = 2;
export const CREDENTIAL_SCAN_MIN_INDICATORS_RANGE = [2, 4] as const;
export const DEFAULT_API_BASE_URL = 'https://api.openai.com';
export const DEFAULT_API_MODEL = 'omni-moderation-latest';
export const DEFAULT_API_TIMEOUT_MS = 3_000;
export const DEFAULT_API_MAX_INFLIGHT = 32;
export const DEFAULT_VERDICT_CACHE_SECS = 3_600;
export const DEFAULT_FAIL_MODE: FailMode = 'open';

const MODE_VALUES: readonly AuditMode[] = ['observe', 'pre_block'];
const KEYWORD_MODE_VALUES: readonly KeywordMode[] = ['keyword_and_api', 'keyword_only', 'api_only'];
const FAIL_MODE_VALUES: readonly FailMode[] = ['open', 'closed'];
/** Host `REQUEST_AUDIT_TIMEOUT_MS`; a plugin timeout at/after this is cut off by the host and allowed. */
const HOST_AUDIT_TIMEOUT_MS = 10_000;
/** The host silently turns these audit statuses into 400; reject them in config instead of lying. */
const FORBIDDEN_REJECT_STATUSES: ReadonlySet<number> = new Set([401, 403, 408, 409, 429]);

export interface AuditConfig {
  readonly enabled: boolean;
  readonly mode: AuditMode;
  /** Upstream model ids (e.g. claude-opus-5.5) that are audited. */
  readonly models: ReadonlySet<string>;
  readonly keywordMode: KeywordMode;
  /** Path to the keyword list file; empty = no local keyword check. */
  readonly keywordsFile: string;
  readonly credentialScan: boolean;
  readonly credentialScanMinIndicators: number;
  readonly rejectStatus: number;
  readonly rejectMessage: string;
  readonly maxTextChars: number;
  /** OpenAI moderation API key; empty = no API call (`error:no_key`). */
  readonly apiKey: string;
  /** Origin without `/v1`, e.g. `https://api.openai.com`. */
  readonly apiBaseUrl: string;
  readonly apiModel: string;
  readonly apiTimeoutMs: number;
  readonly apiMaxInflight: number;
  /** Empty = direct connection (never HTTP(S)_PROXY from the environment). */
  readonly apiProxyUrl: string;
  /** Per-category thresholds; 0 disables that category. */
  readonly thresholds: Readonly<Record<ModerationCategory, number>>;
  readonly failMode: FailMode;
  readonly hashBlacklist: boolean;
  /** SQLite file for the moderation-hit blacklist; empty = memory only. */
  readonly dbFile: string;
  readonly verdictCacheSecs: number;
}

function envName(name: string): string {
  return `${SECURITY_AUDIT_ENV_PREFIX}${name}`;
}

function parseBoolValue(
  raw: string | undefined,
  fallback: boolean,
  name: string,
  logger: PluginLogger,
): boolean {
  if (raw == null || raw.trim() === '') return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on') return true;
  if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false;
  logger.warn(
    { env: envName(name), fallback },
    'plugin-security-audit: invalid boolean config value, using default',
  );
  return fallback;
}

function parseEnumValue<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
  name: string,
  logger: PluginLogger,
): T {
  const value = raw?.trim();
  if (value == null || value === '') return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  logger.warn(
    { env: envName(name), allowed: allowed.join(','), fallback },
    'plugin-security-audit: invalid config value, using default',
  );
  return fallback;
}

function parseIntegerValue(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
  logger: PluginLogger,
): number {
  if (raw == null || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    logger.warn(
      { env: envName(name), min, max, fallback },
      'plugin-security-audit: config value out of range, using default',
    );
    return fallback;
  }
  return parsed;
}

function parseModels(raw: string | undefined, logger: PluginLogger): ReadonlySet<string> {
  const value = raw?.trim();
  if (value == null || value === '') return new Set(DEFAULT_MODELS);
  const models = value
    .split(',')
    .map((model) => model.trim())
    .filter((model) => model !== '');
  if (models.length === 0) {
    logger.warn(
      { env: envName('MODELS'), fallback: DEFAULT_MODELS.join(',') },
      'plugin-security-audit: empty model list, using default',
    );
    return new Set(DEFAULT_MODELS);
  }
  return new Set(models);
}

function parseBaseUrl(raw: string | undefined, logger: PluginLogger): string {
  const value = raw?.trim();
  if (value == null || value === '') return DEFAULT_API_BASE_URL;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported');
    return value.replace(/\/+$/, '');
  } catch {
    logger.warn(
      { env: envName('API_BASE_URL'), fallback: DEFAULT_API_BASE_URL },
      'plugin-security-audit: invalid API base URL, using default',
    );
    return DEFAULT_API_BASE_URL;
  }
}

function parseProxyUrl(raw: string | undefined, logger: PluginLogger): string {
  const value = raw?.trim() ?? '';
  if (value === '') return '';
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'socks:', 'socks4:', 'socks5:', 'socks5h:'].includes(url.protocol)) {
      throw new Error('unsupported');
    }
    return value;
  } catch {
    logger.warn(
      { env: envName('API_PROXY_URL'), fallback: 'direct' },
      'plugin-security-audit: invalid API proxy URL, using direct connection',
    );
    return '';
  }
}

function parseRejectStatus(raw: string | undefined, logger: PluginLogger): number {
  const status = parseIntegerValue(raw, 400, 400, 499, 'REJECT_STATUS', logger);
  if (FORBIDDEN_REJECT_STATUSES.has(status)) {
    logger.warn(
      { env: envName('REJECT_STATUS'), fallback: 400, forbidden: '401,403,408,409,429' },
      'plugin-security-audit: REJECT_STATUS would be normalized to 400 by the host, using default',
    );
    return 400;
  }
  return status;
}

function parseApiTimeoutMs(raw: string | undefined, logger: PluginLogger): number {
  const timeoutMs = parseIntegerValue(
    raw,
    DEFAULT_API_TIMEOUT_MS,
    100,
    30_000,
    'API_TIMEOUT_MS',
    logger,
  );
  if (timeoutMs >= HOST_AUDIT_TIMEOUT_MS) {
    logger.warn(
      { env: envName('API_TIMEOUT_MS'), host_audit_timeout_ms: HOST_AUDIT_TIMEOUT_MS },
      'plugin-security-audit: API_TIMEOUT_MS is not shorter than the host audit timeout; the host will allow the request on timeout even with FAIL_MODE=closed',
    );
  }
  return timeoutMs;
}

function parseThresholds(
  raw: string | undefined,
  logger: PluginLogger,
): Readonly<Record<ModerationCategory, number>> {
  const thresholds: Record<ModerationCategory, number> = { ...DEFAULT_MODERATION_THRESHOLDS };
  const value = raw?.trim();
  if (value == null || value === '') return thresholds;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    logger.warn(
      { env: envName('THRESHOLDS'), fallback: 'default' },
      'plugin-security-audit: THRESHOLDS is not valid JSON, using defaults',
    );
    return thresholds;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    logger.warn(
      { env: envName('THRESHOLDS'), fallback: 'default' },
      'plugin-security-audit: THRESHOLDS must be a JSON object, using defaults',
    );
    return thresholds;
  }
  let invalid = 0;
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!(MODERATION_CATEGORIES as readonly string[]).includes(name)) {
      invalid++;
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      invalid++;
      continue;
    }
    thresholds[name as ModerationCategory] = value;
  }
  if (invalid > 0) {
    logger.warn(
      { env: envName('THRESHOLDS'), invalid_entries: invalid },
      'plugin-security-audit: invalid threshold entries were ignored',
    );
  }
  return thresholds;
}

export function parseConfig(env: NodeJS.ProcessEnv, logger: PluginLogger): AuditConfig {
  const mode = parseEnumValue(env[envName('MODE')], MODE_VALUES, 'observe', 'MODE', logger);
  const keywordMode = parseEnumValue(
    env[envName('KEYWORD_MODE')],
    KEYWORD_MODE_VALUES,
    'keyword_and_api',
    'KEYWORD_MODE',
    logger,
  );
  const rejectMessageRaw = env[envName('REJECT_MESSAGE')]?.trim();
  const apiModelRaw = env[envName('API_MODEL')]?.trim();
  return {
    enabled: parseBoolValue(env[envName('ENABLED')], false, 'ENABLED', logger),
    mode,
    models: parseModels(env[envName('MODELS')], logger),
    keywordMode,
    keywordsFile: env[envName('KEYWORDS_FILE')]?.trim() ?? '',
    credentialScan: parseBoolValue(
      env[envName('CREDENTIAL_SCAN')],
      false,
      'CREDENTIAL_SCAN',
      logger,
    ),
    credentialScanMinIndicators: parseIntegerValue(
      env[envName('CREDENTIAL_SCAN_MIN_INDICATORS')],
      DEFAULT_CREDENTIAL_SCAN_MIN_INDICATORS,
      CREDENTIAL_SCAN_MIN_INDICATORS_RANGE[0],
      CREDENTIAL_SCAN_MIN_INDICATORS_RANGE[1],
      'CREDENTIAL_SCAN_MIN_INDICATORS',
      logger,
    ),
    rejectStatus: parseRejectStatus(env[envName('REJECT_STATUS')], logger),
    rejectMessage:
      rejectMessageRaw == null || rejectMessageRaw === ''
        ? DEFAULT_REJECT_MESSAGE
        : rejectMessageRaw,
    maxTextChars: parseIntegerValue(
      env[envName('MAX_TEXT_CHARS')],
      DEFAULT_MAX_TEXT_CHARS,
      1,
      Number.MAX_SAFE_INTEGER,
      'MAX_TEXT_CHARS',
      logger,
    ),
    apiKey: env[envName('API_KEY')]?.trim() ?? '',
    apiBaseUrl: parseBaseUrl(env[envName('API_BASE_URL')], logger),
    apiModel: apiModelRaw == null || apiModelRaw === '' ? DEFAULT_API_MODEL : apiModelRaw,
    apiTimeoutMs: parseApiTimeoutMs(env[envName('API_TIMEOUT_MS')], logger),
    apiMaxInflight: parseIntegerValue(
      env[envName('API_MAX_INFLIGHT')],
      DEFAULT_API_MAX_INFLIGHT,
      1,
      1024,
      'API_MAX_INFLIGHT',
      logger,
    ),
    apiProxyUrl: parseProxyUrl(env[envName('API_PROXY_URL')], logger),
    thresholds: parseThresholds(env[envName('THRESHOLDS')], logger),
    failMode: parseEnumValue(
      env[envName('FAIL_MODE')],
      FAIL_MODE_VALUES,
      DEFAULT_FAIL_MODE,
      'FAIL_MODE',
      logger,
    ),
    hashBlacklist: parseBoolValue(env[envName('HASH_BLACKLIST')], true, 'HASH_BLACKLIST', logger),
    dbFile: env[envName('DB_FILE')]?.trim() ?? '',
    verdictCacheSecs: parseIntegerValue(
      env[envName('VERDICT_CACHE_SECS')],
      DEFAULT_VERDICT_CACHE_SECS,
      0,
      31_536_000,
      'VERDICT_CACHE_SECS',
      logger,
    ),
  };
}
