import type { PluginLogger } from '@kiro2claude/plugin-api';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CREDENTIAL_SCAN_MIN_INDICATORS,
  DEFAULT_MAX_TEXT_CHARS,
  DEFAULT_MODELS,
  DEFAULT_REJECT_MESSAGE,
  parseConfig,
} from '../src/config.js';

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
});
