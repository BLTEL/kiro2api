/**
 * 模拟缓存的 `fixed_ratio` 模式(issue #4 子项 4 追加):完全不看客户端的 `cache_control`、
 * 不用账本,按固定比例把 prompt 总量合成为「input 2 + 缓存读 + 缓存写」。
 *
 * 和 `prefix` 模式是两套算法,只共用「总量沿用网关自己的 prompt」这一条口径。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cacheSimLedgerSize,
  closeCacheSim,
  fixedRatioUsage,
  freezeCacheSim,
  initCacheSim,
} from '../../../src/claude/cache-sim/meter.js';

const MODEL = 'claude-opus-5-5';
const LONG = 'The quick brown fox jumps over the lazy dog near the riverbank. '.repeat(80);

let dir: string | undefined;

afterEach(() => {
  closeCacheSim();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function tempDir(): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixed-ratio-'));
  return dir;
}

/** `marked` 决定要不要带 `cache_control`:固定比例模式对两者必须给出同一结果。 */
function body(marked: boolean): Record<string, unknown> {
  const system: Record<string, unknown> = { type: 'text', text: LONG };
  if (marked) system.cache_control = { type: 'ephemeral', ttl: '1h' };
  return {
    model: MODEL,
    max_tokens: 64,
    system: [system],
    messages: [
      { role: 'user', content: LONG },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next?' },
    ],
  };
}

describe('固定比例的算法', () => {
  it('总量 1000、比例 0.8 → input 2、读 798、写 200', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8 });
    const usage = fixedRatioUsage(1000);
    expect(usage).toMatchObject({ inputTokens: 2, cacheReadTokens: 798, cacheWriteTokens: 200 });
    expect(usage?.cacheCreation).toEqual({ ephemeral5m: 200, ephemeral1h: 0 });
  });

  it('1h 写入恒为 0:合成计费绝不让下游按 1h 的更高价收', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8 });
    for (const total of [3, 1000, 677_700]) {
      const usage = fixedRatioUsage(total);
      expect(usage?.cacheCreation.ephemeral1h, `总量 ${total}`).toBe(0);
      expect(usage?.cacheCreation.ephemeral5m).toBe(usage?.cacheWriteTokens);
    }
  });

  it('三项守恒:input + 读 + 写 = 总量', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8 });
    for (const total of [0, 1, 2, 3, 7, 999, 1000, 100_001, 677_700]) {
      const u = fixedRatioUsage(total);
      expect(
        (u?.inputTokens ?? 0) + (u?.cacheReadTokens ?? 0) + (u?.cacheWriteTokens ?? 0),
        `总量 ${total}`,
      ).toBe(total);
    }
  });

  it('缓存读向下取整,余数归缓存写', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8 });
    // (7 − 2) × 0.8 = 4.0 → 读 4、写 1。
    expect(fixedRatioUsage(7)).toMatchObject({
      inputTokens: 2,
      cacheReadTokens: 4,
      cacheWriteTokens: 1,
    });
    // (9 − 2) × 0.8 = 5.6 → 读 5、写 2。
    expect(fixedRatioUsage(9)).toMatchObject({
      inputTokens: 2,
      cacheReadTokens: 5,
      cacheWriteTokens: 2,
    });
  });

  it('退化:总量 0 / 1 / 2 时全算 input,不凭空造缓存', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8 });
    expect(fixedRatioUsage(0)).toMatchObject({
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(fixedRatioUsage(1)).toMatchObject({
      inputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    expect(fixedRatioUsage(2)).toMatchObject({
      inputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it('比例边界 0:其余全算缓存写', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0 });
    expect(fixedRatioUsage(1000)).toMatchObject({
      inputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 998,
    });
  });

  it('比例边界 1:其余全算缓存读', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 1 });
    expect(fixedRatioUsage(1000)).toMatchObject({
      inputTokens: 2,
      cacheReadTokens: 998,
      cacheWriteTokens: 0,
    });
  });

  it('只在 fixed_ratio 模式下有值', () => {
    initCacheSim({ mode: 'off' });
    expect(fixedRatioUsage(1000)).toBeUndefined();
    initCacheSim({ mode: 'prefix' });
    expect(fixedRatioUsage(1000)).toBeUndefined();
  });
});

describe('不看客户端的 cache_control、不碰账本', () => {
  it('带不带 cache_control 结果一样', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8 });
    // 算法只取总量,请求体根本不参与;两次冻结都不该产生快照。
    expect(freezeCacheSim(body(true), 'system')?.snapshot).toBeUndefined();
    expect(freezeCacheSim(body(false), 'system')?.snapshot).toBeUndefined();
    expect(fixedRatioUsage(1000)).toEqual(fixedRatioUsage(1000));
  });

  it('不读不写账本文件', () => {
    const file = path.join(tempDir(), 'cache-sim.json');
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8, file });
    freezeCacheSim(body(true), 'system');
    fixedRatioUsage(1000);
    expect(cacheSimLedgerSize()).toBe(0);
    closeCacheSim();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('已有的账本文件也不读', () => {
    const file = path.join(tempDir(), 'cache-sim.json');
    // 先用 prefix 模式写一条进去。
    initCacheSim({ mode: 'prefix', file });
    const snap = freezeCacheSim(
      {
        model: MODEL,
        max_tokens: 64,
        system: [{ type: 'text', text: LONG, cache_control: { type: 'ephemeral' } }],
        messages: [
          { role: 'user', content: LONG },
          { role: 'assistant', content: 'ok' },
        ],
      },
      'system',
    );
    expect(snap?.snapshot).toBeDefined();
    closeCacheSim();

    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8, file });
    expect(cacheSimLedgerSize()).toBe(0);
  });
});

describe('请求日志的 cache_sim 列', () => {
  it('三种模式各自的取值', () => {
    initCacheSim({ mode: 'off' });
    expect(freezeCacheSim(body(true), 'system')).toBeUndefined();

    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8 });
    expect(freezeCacheSim(body(true), 'system')?.reason).toBe('fixed_ratio');

    initCacheSim({ mode: 'prefix' });
    expect(freezeCacheSim(body(true), 'system')?.reason).toBe('prefix');
  });

  it('不模拟时记的是原因,不是模式名(两种模式都是)', () => {
    const gpt = { ...body(true), model: 'gpt-5.6-sol' };
    for (const mode of ['prefix', 'fixed_ratio'] as const) {
      initCacheSim({ mode, readRatio: 0.8 });
      expect(freezeCacheSim(gpt, 'system')?.reason, mode).toBe('unsupported_model');
    }
  });
});

describe('非 Claude 模型:fixed_ratio 也必须按模型过滤', () => {
  const gpt = { model: 'gpt-5.6-sol', max_tokens: 64, messages: [{ role: 'user', content: LONG }] };

  it('GPT 请求冻结后,这个请求拿不到模拟值', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8 });
    const freeze = freezeCacheSim(gpt, 'system');
    expect(freeze?.reason).toBe('unsupported_model');
    expect(freeze?.simulate).toBe(false);
  });

  it('Claude 请求照常模拟', () => {
    initCacheSim({ mode: 'fixed_ratio', readRatio: 0.8 });
    const freeze = freezeCacheSim(body(false), 'system');
    expect(freeze?.reason).toBe('fixed_ratio');
    expect(freeze?.simulate).toBe(true);
  });
});
