import type { PluginLogger } from '@kiro2claude/plugin-api';

/**
 * Configuration for the security-audit plugin. Every variable is read from
 * `ctx.env` at startup (the host config schema does not know plugin keys).
 * Out-of-range values are logged at warn and fall back to the default below.
 */

export const SECURITY_AUDIT_ENV_PREFIX = 'KIRO2CLAUDE_SECURITY_AUDIT_';

export type AuditMode = 'observe' | 'pre_block';
export type KeywordMode = 'keyword_and_api' | 'keyword_only' | 'api_only';

export const DEFAULT_MODELS: readonly string[] = ['claude-opus-5.5', 'claude-sonnet-5.5'];
export const DEFAULT_REJECT_MESSAGE = 'This request cannot be processed.';
export const DEFAULT_MAX_TEXT_CHARS = 12_000;
export const DEFAULT_CREDENTIAL_SCAN_MIN_INDICATORS = 2;
export const CREDENTIAL_SCAN_MIN_INDICATORS_RANGE = [2, 4] as const;

const MODE_VALUES: readonly AuditMode[] = ['observe', 'pre_block'];
const KEYWORD_MODE_VALUES: readonly KeywordMode[] = ['keyword_and_api', 'keyword_only', 'api_only'];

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
    rejectStatus: parseIntegerValue(
      env[envName('REJECT_STATUS')],
      400,
      400,
      499,
      'REJECT_STATUS',
      logger,
    ),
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
  };
}
