import { performance } from 'node:perf_hooks';
import type { PluginLogger } from '@kiro2claude/plugin-api';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_KEYWORD_SET,
  MAX_KEYWORD_CHARS,
  MAX_KEYWORDS,
  PLAIN_TEXT_CATEGORY,
  parseKeywordSource,
} from '../src/keywords.js';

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

describe('parseKeywordSource', () => {
  it('reads category → string[] JSON and returns the matched category', () => {
    const { logger, warnings } = createLogger();
    const set = parseKeywordSource(
      JSON.stringify({ abuse: ['违禁词', 'Bad   Word'], scam: ['诈骗'] }),
      logger,
    );
    expect(set.size).toBe(3);
    expect(warnings).toEqual([]);
    expect(set.find('这是一个违禁词')).toEqual({ category: 'abuse' });
    expect(set.find('this is a bad word')).toEqual({ category: 'abuse' });
    expect(set.find('这是诈骗')).toEqual({ category: 'scam' });
    expect(set.find('clean text')).toBeUndefined();
  });

  it('reads one keyword per line plain text with # comments; category is plain', () => {
    const { logger, warnings } = createLogger();
    const set = parseKeywordSource('# comment\n违禁词\n\n  API   Key  \n', logger);
    expect(set.size).toBe(2);
    expect(warnings).toEqual([]);
    expect(set.find('my api key here')).toEqual({ category: PLAIN_TEXT_CATEGORY });
    expect(set.find('这是违禁词')).toEqual({ category: PLAIN_TEXT_CATEGORY });
  });

  it('skips keywords over the length limit and keywords beyond the entry limit', () => {
    const { logger, warnings } = createLogger();
    const tooLong = 'a'.repeat(MAX_KEYWORD_CHARS + 1);
    const set = parseKeywordSource(`ok\n${tooLong}\n`, logger);
    expect(set.size).toBe(1);
    expect(warnings).toHaveLength(1);

    const lines = Array.from({ length: MAX_KEYWORDS + 3 }, (_, i) => `kw${i}`);
    const capped = parseKeywordSource(lines.join('\n'), logger);
    expect(capped.size).toBe(MAX_KEYWORDS);
    expect(
      warnings.some((w) => (w as { max_keywords?: number }).max_keywords === MAX_KEYWORDS),
    ).toBe(true);
  });

  it('invalid JSON gives an empty set and a warning', () => {
    const { logger, warnings } = createLogger();
    const set = parseKeywordSource('{not json', logger);
    expect(set.size).toBe(0);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('matches Chinese keywords', () => {
    const { logger } = createLogger();
    const set = parseKeywordSource('{"category":["暴力恐怖"]}', logger);
    expect(set.find('这里有暴力恐怖内容')).toEqual({ category: 'category' });
  });

  it('follows failure links through overlapping prefixes and suffixes', () => {
    const { logger } = createLogger();
    const set = parseKeywordSource(
      JSON.stringify({
        she: ['she'],
        he: ['he'],
        hers: ['hers'],
        his: ['his'],
        theirs: ['theirs'],
      }),
      logger,
    );
    expect(set.find('ushers')).toEqual({ category: 'she' });
    expect(set.find('theirs')).toEqual({ category: 'he' });
    expect(set.find('his')).toEqual({ category: 'his' });
    expect(set.find('hers')).toEqual({ category: 'he' });
    expect(set.find('hello')).toEqual({ category: 'he' });
    expect(set.find('xyz')).toBeUndefined();
  });

  it('EMPTY_KEYWORD_SET never matches', () => {
    expect(EMPTY_KEYWORD_SET.size).toBe(0);
    expect(EMPTY_KEYWORD_SET.find('anything')).toBeUndefined();
  });
});

describe('performance', () => {
  it('scans 10k keywords against a 128k-character text in under a second', () => {
    const { logger } = createLogger();
    const keywords = Array.from({ length: MAX_KEYWORDS }, (_, i) => `敏感词${i}号`);
    const set = parseKeywordSource(JSON.stringify({ perf: keywords }), logger);
    expect(set.size).toBe(MAX_KEYWORDS);
    const text = '安全内容abc，'.repeat(Math.ceil(128_000 / 7)).slice(0, 128_000);
    expect(text.length).toBe(128_000);

    const started = performance.now();
    const result = set.find(text);
    const elapsed = performance.now() - started;

    expect(result).toBeUndefined();
    expect(elapsed).toBeLessThan(1000);
  });
});
