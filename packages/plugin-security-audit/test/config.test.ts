import type { PluginLogger } from '@kiro2claude/plugin-api';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_API_MAX_INFLIGHT,
  DEFAULT_API_MODEL,
  DEFAULT_API_TIMEOUT_MS,
  DEFAULT_CREDENTIAL_SCAN_MIN_INDICATORS,
  DEFAULT_FAIL_MODE,
  DEFAULT_MAX_TEXT_CHARS,
  DEFAULT_MODELS,
  DEFAULT_REJECT_MESSAGE,
  DEFAULT_VERDICT_CACHE_SECS,
  parseConfig,
} from '../src/config.js';
import {
  DEFAULT_MODERATION_THRESHOLDS,
  MODERATION_CATEGORIES,
  type ModerationCategory,
} from '../src/moderation.js';

function createLogger(): { logger: PluginLogger; warnings: object[] } {
  const warnings: object[] = [];
  return {
    logger: {
      info: () => {},
      warn: (obj) => warnings.push(obj),
      error: () => {},
    },
    warnings,
  };
}

describe('parseConfig', () => {
  it('uses the documented defaults when nothing is set', () => {
    const { logger, warnings } = createLogger();
    const config = parseConfig({}, logger);
    expect(config).toMatchObject({
      enabled: false,
      mode: 'observe',
      keywordMode: 'keyword_and_api',
      keywordsFile: '',
      credentialScan: false,
      credentialScanMinIndicators: DEFAULT_CREDENTIAL_SCAN_MIN_INDICATORS,
      rejectStatus: 400,
      rejectMessage: DEFAULT_REJECT_MESSAGE,
      maxTextChars: DEFAULT_MAX_TEXT_CHARS,
    });
    expect([...config.models]).toEqual([...DEFAULT_MODELS]);
    expect(warnings).toEqual([]);
  });

  it('reads valid overrides', () => {
    const { logger, warnings } = createLogger();
    const config = parseConfig(
      {
        KIRO2CLAUDE_SECURITY_AUDIT_ENABLED: 'true',
        KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'pre_block',
        KIRO2CLAUDE_SECURITY_AUDIT_MODELS: ' claude-opus-5.5, claude-haiku-5.5 ',
        KIRO2CLAUDE_SECURITY_AUDIT_KEYWORD_MODE: 'keyword_only',
        KIRO2CLAUDE_SECURITY_AUDIT_KEYWORDS_FILE: '/etc/kiro/keywords.txt',
        KIRO2CLAUDE_SECURITY_AUDIT_CREDENTIAL_SCAN: 'on',
        KIRO2CLAUDE_SECURITY_AUDIT_CREDENTIAL_SCAN_MIN_INDICATORS: '4',
        KIRO2CLAUDE_SECURITY_AUDIT_REJECT_STATUS: '451',
        KIRO2CLAUDE_SECURITY_AUDIT_REJECT_MESSAGE: 'Blocked by policy.',
        KIRO2CLAUDE_SECURITY_AUDIT_MAX_TEXT_CHARS: '500',
      },
      logger,
    );
    expect(config.enabled).toBe(true);
    expect(config.mode).toBe('pre_block');
    expect([...config.models]).toEqual(['claude-opus-5.5', 'claude-haiku-5.5']);
    expect(config.keywordMode).toBe('keyword_only');
    expect(config.keywordsFile).toBe('/etc/kiro/keywords.txt');
    expect(config.credentialScan).toBe(true);
    expect(config.credentialScanMinIndicators).toBe(4);
    expect(config.rejectStatus).toBe(451);
    expect(config.rejectMessage).toBe('Blocked by policy.');
    expect(config.maxTextChars).toBe(500);
    expect(warnings).toEqual([]);
  });

  it('warns and falls back to defaults for out-of-range / invalid values', () => {
    const { logger, warnings } = createLogger();
    const config = parseConfig(
      {
        KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'nope',
        KIRO2CLAUDE_SECURITY_AUDIT_KEYWORD_MODE: 'nope',
        KIRO2CLAUDE_SECURITY_AUDIT_CREDENTIAL_SCAN: 'maybe',
        KIRO2CLAUDE_SECURITY_AUDIT_CREDENTIAL_SCAN_MIN_INDICATORS: '1',
        KIRO2CLAUDE_SECURITY_AUDIT_REJECT_STATUS: '500',
        KIRO2CLAUDE_SECURITY_AUDIT_MAX_TEXT_CHARS: '0',
      },
      logger,
    );
    expect(config.mode).toBe('observe');
    expect(config.keywordMode).toBe('keyword_and_api');
    expect(config.credentialScan).toBe(false);
    expect(config.credentialScanMinIndicators).toBe(DEFAULT_CREDENTIAL_SCAN_MIN_INDICATORS);
    expect(config.rejectStatus).toBe(400);
    expect(config.maxTextChars).toBe(DEFAULT_MAX_TEXT_CHARS);
    expect(warnings).toHaveLength(6);
    for (const warning of warnings) {
      expect(Object.keys(warning).sort()).toEqual(expect.arrayContaining(['env', 'fallback']));
    }
  });

  it('falls back to the default model list for an empty MODELS value', () => {
    const { logger, warnings } = createLogger();
    const config = parseConfig({ KIRO2CLAUDE_SECURITY_AUDIT_MODELS: ' , , ' }, logger);
    expect([...config.models]).toEqual([...DEFAULT_MODELS]);
    expect(warnings).toHaveLength(1);
  });

  it('uses the documented moderation defaults', () => {
    const { logger, warnings } = createLogger();
    const config = parseConfig({}, logger);
    expect(config).toMatchObject({
      apiKey: '',
      apiBaseUrl: DEFAULT_API_BASE_URL,
      apiModel: DEFAULT_API_MODEL,
      apiTimeoutMs: DEFAULT_API_TIMEOUT_MS,
      apiMaxInflight: DEFAULT_API_MAX_INFLIGHT,
      apiProxyUrl: '',
      failMode: DEFAULT_FAIL_MODE,
      hashBlacklist: true,
      dbFile: '',
      verdictCacheSecs: DEFAULT_VERDICT_CACHE_SECS,
    });
    expect(config.thresholds).toEqual(DEFAULT_MODERATION_THRESHOLDS);
    expect(warnings).toEqual([]);
  });

  it('reads moderation overrides and partial thresholds', () => {
    const { logger, warnings } = createLogger();
    const config = parseConfig(
      {
        KIRO2CLAUDE_SECURITY_AUDIT_API_KEY: 'sk-test-key',
        KIRO2CLAUDE_SECURITY_AUDIT_API_BASE_URL: 'https://moderation.internal/openai/',
        KIRO2CLAUDE_SECURITY_AUDIT_API_MODEL: 'custom-model',
        KIRO2CLAUDE_SECURITY_AUDIT_API_TIMEOUT_MS: '2500',
        KIRO2CLAUDE_SECURITY_AUDIT_API_MAX_INFLIGHT: '4',
        KIRO2CLAUDE_SECURITY_AUDIT_API_PROXY_URL: 'socks5://127.0.0.1:1080',
        KIRO2CLAUDE_SECURITY_AUDIT_THRESHOLDS: JSON.stringify({ hate: 0.9, violence: 0 }),
        KIRO2CLAUDE_SECURITY_AUDIT_FAIL_MODE: 'closed',
        KIRO2CLAUDE_SECURITY_AUDIT_HASH_BLACKLIST: 'false',
        KIRO2CLAUDE_SECURITY_AUDIT_DB_FILE: '/data/blocked.db',
        KIRO2CLAUDE_SECURITY_AUDIT_VERDICT_CACHE_SECS: '60',
      },
      logger,
    );
    expect(config.apiKey).toBe('sk-test-key');
    expect(config.apiBaseUrl).toBe('https://moderation.internal/openai');
    expect(config.apiModel).toBe('custom-model');
    expect(config.apiTimeoutMs).toBe(2500);
    expect(config.apiMaxInflight).toBe(4);
    expect(config.apiProxyUrl).toBe('socks5://127.0.0.1:1080');
    expect(config.thresholds).toEqual({
      ...DEFAULT_MODERATION_THRESHOLDS,
      hate: 0.9,
      violence: 0,
    });
    expect(config.failMode).toBe('closed');
    expect(config.hashBlacklist).toBe(false);
    expect(config.dbFile).toBe('/data/blocked.db');
    expect(config.verdictCacheSecs).toBe(60);
    expect(warnings).toEqual([]);
  });

  it('warns and falls back for invalid moderation config values', () => {
    const { logger, warnings } = createLogger();
    const config = parseConfig(
      {
        KIRO2CLAUDE_SECURITY_AUDIT_API_BASE_URL: 'ftp://example.com',
        KIRO2CLAUDE_SECURITY_AUDIT_API_PROXY_URL: 'not a url',
        KIRO2CLAUDE_SECURITY_AUDIT_API_TIMEOUT_MS: '10',
        KIRO2CLAUDE_SECURITY_AUDIT_API_MAX_INFLIGHT: '0',
        KIRO2CLAUDE_SECURITY_AUDIT_THRESHOLDS: JSON.stringify({ hate: 2, unknown: 0.5 }),
        KIRO2CLAUDE_SECURITY_AUDIT_FAIL_MODE: 'sometimes',
        KIRO2CLAUDE_SECURITY_AUDIT_VERDICT_CACHE_SECS: '-1',
      },
      logger,
    );
    expect(config.apiBaseUrl).toBe(DEFAULT_API_BASE_URL);
    expect(config.apiProxyUrl).toBe('');
    expect(config.apiTimeoutMs).toBe(DEFAULT_API_TIMEOUT_MS);
    expect(config.apiMaxInflight).toBe(DEFAULT_API_MAX_INFLIGHT);
    expect(config.thresholds).toEqual(DEFAULT_MODERATION_THRESHOLDS);
    expect(config.failMode).toBe(DEFAULT_FAIL_MODE);
    expect(config.verdictCacheSecs).toBe(DEFAULT_VERDICT_CACHE_SECS);
    expect(warnings.length).toBeGreaterThanOrEqual(7);
  });

  it('rejects REJECT_STATUS values the host rewrites to 400', () => {
    const { logger, warnings } = createLogger();
    for (const status of ['401', '403', '408', '409', '429']) {
      const config = parseConfig({ KIRO2CLAUDE_SECURITY_AUDIT_REJECT_STATUS: status }, logger);
      expect(config.rejectStatus).toBe(400);
    }
    expect(warnings.length).toBe(5);
  });

  it('warns when API_TIMEOUT_MS is not shorter than the host audit timeout', () => {
    const { logger, warnings } = createLogger();
    const config = parseConfig({ KIRO2CLAUDE_SECURITY_AUDIT_API_TIMEOUT_MS: '10000' }, logger);
    expect(config.apiTimeoutMs).toBe(10_000);
    expect(
      warnings.some(
        (warning) =>
          (warning as { host_audit_timeout_ms?: number }).host_audit_timeout_ms === 10_000,
      ),
    ).toBe(true);
  });

  it('every moderation category has a default threshold in [0, 1]', () => {
    const keys = Object.keys(DEFAULT_MODERATION_THRESHOLDS) as ModerationCategory[];
    expect(keys.sort()).toEqual([...MODERATION_CATEGORIES].sort());
    for (const category of MODERATION_CATEGORIES) {
      expect(DEFAULT_MODERATION_THRESHOLDS[category]).toBeGreaterThanOrEqual(0);
      expect(DEFAULT_MODERATION_THRESHOLDS[category]).toBeLessThanOrEqual(1);
    }
  });
});
