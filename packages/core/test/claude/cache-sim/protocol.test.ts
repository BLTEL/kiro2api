/**
 * 下游模拟缓存的 wire 规则(issue #4 子项 3):单个 `cache_control` 怎么认、最小可缓存阈值怎么查。
 * 断点组合、n-1 与哈希链在 profile.test.ts。
 */
import { describe, expect, it } from 'vitest';
import {
  CACHE_LOOKBACK_POSITIONS,
  MAX_CACHE_BREAKPOINTS,
  minCacheableTokens,
  parseCacheControl,
} from '../../../src/claude/cache-sim/protocol.js';

describe('parseCacheControl', () => {
  it('没写或写 null 算没有断点', () => {
    expect(parseCacheControl(undefined)).toEqual({ kind: 'none' });
    expect(parseCacheControl(null)).toEqual({ kind: 'none' });
  });

  it('ephemeral 默认 5m,ttl 只认 5m 和 1h', () => {
    expect(parseCacheControl({ type: 'ephemeral' })).toEqual({ kind: 'marker', ttl: '5m' });
    expect(parseCacheControl({ type: 'ephemeral', ttl: '5m' })).toEqual({
      kind: 'marker',
      ttl: '5m',
    });
    expect(parseCacheControl({ type: 'ephemeral', ttl: '1h' })).toEqual({
      kind: 'marker',
      ttl: '1h',
    });
  });

  it.each([
    ['type 不是 ephemeral', { type: 'persistent' }],
    ['缺 type', { ttl: '1h' }],
    ['ttl 不认识', { type: 'ephemeral', ttl: '10m' }],
    ['ttl 是数字', { type: 'ephemeral', ttl: 3600 }],
    ['整个值是字符串', 'ephemeral'],
    ['整个值是数组', [{ type: 'ephemeral' }]],
  ])('%s → invalid', (_name, value) => {
    expect(parseCacheControl(value)).toEqual({ kind: 'invalid' });
  });
});

describe('minCacheableTokens', () => {
  it('按上游 id(点号形式)查 derive.ts 同一张表', () => {
    expect(minCacheableTokens('claude-opus-5.5')).toBe(512);
    expect(minCacheableTokens('claude-opus-4.7')).toBe(2048);
    expect(minCacheableTokens('claude-opus-4.6')).toBe(4096);
    expect(minCacheableTokens('claude-sonnet-4.5')).toBe(1024);
    expect(minCacheableTokens('claude-opus-5')).toBe(512);
  });

  it('表里没有的模型按 1024,与 derive.ts 的兜底一致', () => {
    expect(minCacheableTokens('claude-opus-9.9')).toBe(1024);
  });
});

describe('常量', () => {
  it('最多 4 个断点,往前查 20 个位置', () => {
    expect(MAX_CACHE_BREAKPOINTS).toBe(4);
    expect(CACHE_LOOKBACK_POSITIONS).toBe(20);
  });
});
