/**
 * 下游模拟缓存的账本、冻结与落盘(issue #4 子项 4)。这里只测 `meter.ts` 本身:分域、过期、
 * 容量淘汰、落盘与重启、文件损坏、以及「按模拟比例重新分配网关总量」的取整。
 * 接入请求链路的部分见 `test/claude/cache-sim-wire.test.ts`。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  __testing__,
  buildCacheSimSnapshot,
  cacheSimLedgerSize,
  cacheSimScope,
  closeCacheSim,
  commitCacheSimSnapshot,
  initCacheSim,
  scaleCacheSimSplit,
} from '../../../src/claude/cache-sim/meter.js';

const MODEL = 'claude-opus-5-5';
/** 单独就远超 opus-5.5 的 512 token 阈值。 */
const LONG = 'The quick brown fox jumps over the lazy dog near the riverbank. '.repeat(80);
const MARK = { type: 'ephemeral' as const };

let dir: string | undefined;

afterEach(() => {
  closeCacheSim();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function tempDir(): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-sim-'));
  return dir;
}

/** 系统提示带一个 5m 断点的请求;`turns` 条用户消息。 */
function body(turns = 1, systemTtl: '5m' | '1h' = '5m'): Record<string, unknown> {
  const messages = [];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `${LONG} #${i}` });
  }
  return {
    model: MODEL,
    max_tokens: 64,
    system: [{ type: 'text', text: LONG, cache_control: { type: 'ephemeral', ttl: systemTtl } }],
    messages,
  };
}

function snapshot(b: unknown, scope = 'system') {
  const snap = buildCacheSimSnapshot(b, scope);
  if (snap === undefined) throw new Error('expected a snapshot');
  return snap;
}

describe('作用域', () => {
  it('有客户端 Key 时按 Key 分域,没有时是 system', () => {
    expect(cacheSimScope('ab12cd34')).toBe('client-key:ab12cd34');
    expect(cacheSimScope(undefined)).toBe('system');
  });

  it('账本键带版本号:换版本号后旧条目不再命中', () => {
    const key = __testing__.entryKey('system', 'prefix-hash');
    expect(key).not.toContain('prefix-hash');
    expect(__testing__.entryKey('system', 'prefix-hash', 'v2')).not.toBe(key);
  });
});

describe('验收:同一 Key 首轮读取为 0,次轮读取等于上一轮的覆盖量', () => {
  it('首轮无命中、写入系统提示那一段;提交后次轮整段命中', () => {
    initCacheSim({ mode: 'prefix' });
    const first = snapshot(body(1));
    expect(first.hit).toBeUndefined();
    expect(first.split.cacheReadTokens).toBe(0);
    expect(first.split.cacheWriteTokens).toBeGreaterThan(512);

    commitCacheSimSnapshot(first);
    const second = snapshot(body(3));
    expect(second.hit?.tokens).toBe(first.split.cacheWriteTokens);
    expect(second.split.cacheReadTokens).toBe(first.split.cacheWriteTokens);
    expect(second.split.cacheWriteTokens).toBe(0);
  });

  it('不提交就不写:失败的那一轮之后仍然读不到', () => {
    initCacheSim({ mode: 'prefix' });
    snapshot(body(1));
    expect(snapshot(body(3)).hit).toBeUndefined();
    expect(cacheSimLedgerSize()).toBe(0);
  });

  it('提交是幂等的', () => {
    initCacheSim({ mode: 'prefix' });
    const first = snapshot(body(1));
    commitCacheSimSnapshot(first);
    const size = cacheSimLedgerSize();
    commitCacheSimSnapshot(first);
    commitCacheSimSnapshot(first);
    expect(cacheSimLedgerSize()).toBe(size);
  });
});

describe('验收:两个 Key 的缓存不串;过期后不命中', () => {
  it('A 写进去的,B 读不到', () => {
    initCacheSim({ mode: 'prefix' });
    commitCacheSimSnapshot(snapshot(body(1), cacheSimScope('aaa')));
    expect(snapshot(body(3), cacheSimScope('bbb')).hit).toBeUndefined();
    expect(snapshot(body(3), cacheSimScope('aaa')).hit).toBeDefined();
  });

  it('过期的条目不命中', () => {
    initCacheSim({ mode: 'prefix', ttlFloorS: 0 });
    commitCacheSimSnapshot(snapshot(body(1)));
    // 5m 声明 + floor 0 → 5 分钟有效期。
    __testing__.advance(5 * 60_000 + 1);
    expect(snapshot(body(3)).hit).toBeUndefined();
  });

  it('有效期取「声明的 TTL」和 floor 里大的那个', () => {
    initCacheSim({ mode: 'prefix', ttlFloorS: 3600 });
    commitCacheSimSnapshot(snapshot(body(1)));
    __testing__.advance(5 * 60_000 + 1);
    expect(snapshot(body(3)).hit).toBeDefined();
    __testing__.advance(3_600_000);
    expect(snapshot(body(3)).hit).toBeUndefined();
  });

  it('命中就续期,和 Anthropic 一样读一次续一次', () => {
    initCacheSim({ mode: 'prefix', ttlFloorS: 0 });
    commitCacheSimSnapshot(snapshot(body(1)));
    for (let i = 0; i < 5; i++) {
      __testing__.advance(4 * 60_000);
      const next = snapshot(body(3));
      expect(next.hit, `第 ${i + 1} 次`).toBeDefined();
      commitCacheSimSnapshot(next);
    }
  });

  it('只读查询不续期:冻结查过之后不提交,条目照常到期', () => {
    initCacheSim({ mode: 'prefix', ttlFloorS: 0 });
    commitCacheSimSnapshot(snapshot(body(1)));
    __testing__.advance(4 * 60_000);
    expect(snapshot(body(3)).hit).toBeDefined();
    __testing__.advance(60_001);
    expect(snapshot(body(3)).hit).toBeUndefined();
  });
});

describe('容量', () => {
  it('超出上限时按最后命中时间淘汰,最久没命中的先走', () => {
    initCacheSim({ mode: 'prefix', maxEntries: 4 });
    const written: string[] = [];
    for (let i = 0; i < 6; i++) {
      const snap = snapshot(body(1, i % 2 === 0 ? '5m' : '1h'), `client-key:k${i}`);
      commitCacheSimSnapshot(snap);
      written.push(snap.entryKeys[0] as string);
      __testing__.advance(1000);
    }
    expect(cacheSimLedgerSize()).toBeLessThanOrEqual(4);
    expect(__testing__.hasEntry(written.at(-1) as string)).toBe(true);
    expect(__testing__.hasEntry(written[0] as string)).toBe(false);
  });
});

describe('落盘', () => {
  it('写出的文件权限 0600,只有哈希和数字,没有请求内容', () => {
    const file = path.join(tempDir(), 'cache-sim.json');
    initCacheSim({ mode: 'prefix', file });
    commitCacheSimSnapshot(snapshot(body(1)));
    closeCacheSim();

    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toContain('fox jumps');
    expect(raw).not.toContain('claude-opus');
  });

  it('验收:重启后读回未过期的条目', () => {
    const file = path.join(tempDir(), 'cache-sim.json');
    initCacheSim({ mode: 'prefix', file });
    commitCacheSimSnapshot(snapshot(body(1)));
    closeCacheSim();

    initCacheSim({ mode: 'prefix', file });
    expect(cacheSimLedgerSize()).toBe(1);
    expect(snapshot(body(3)).hit).toBeDefined();
  });

  it('启动时丢掉已过期的条目', () => {
    const file = path.join(tempDir(), 'cache-sim.json');
    initCacheSim({ mode: 'prefix', file, ttlFloorS: 0 });
    commitCacheSimSnapshot(snapshot(body(1)));
    closeCacheSim();

    __testing__.advance(5 * 60_000 + 1);
    initCacheSim({ mode: 'prefix', file, ttlFloorS: 0 });
    expect(cacheSimLedgerSize()).toBe(0);
  });

  it('文件损坏时不崩:打 warn、把坏文件改名留存、从空账本开始', () => {
    const file = path.join(tempDir(), 'cache-sim.json');
    fs.writeFileSync(file, '{ this is not json');
    expect(() => initCacheSim({ mode: 'prefix', file })).not.toThrow();
    expect(cacheSimLedgerSize()).toBe(0);
    const kept = fs.readdirSync(path.dirname(file)).filter((n) => n.includes('corrupt'));
    expect(kept).toHaveLength(1);
    // 新账本照常能用、照常写回。
    commitCacheSimSnapshot(snapshot(body(1)));
    closeCacheSim();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).entries).toHaveLength(1);
  });

  it('模式为 off 时不建账本、不读写文件', () => {
    const file = path.join(tempDir(), 'cache-sim.json');
    initCacheSim({ mode: 'off', file });
    expect(buildCacheSimSnapshot(body(1), 'system')).toBeUndefined();
    closeCacheSim();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('按模拟比例重新分配网关的 prompt 总量', () => {
  const split = (input: number, read: number, write: number) => ({
    split: { inputTokens: input, cacheReadTokens: read, cacheWriteTokens: write },
    profileTotal: input + read + write,
    writeByTtl: { ephemeral5m: write, ephemeral1h: 0 },
  });

  it('三项之和恒等于总量', () => {
    for (const total of [1, 7, 999, 1234, 100_000]) {
      const s = scaleCacheSimSplit(split(300, 5000, 700) as never, total);
      expect(s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens).toBe(total);
    }
  });

  it('验收:最后一条消息的 input ≥ 1,哪怕比例四舍五入成 0', () => {
    const s = scaleCacheSimSplit(split(1, 100_000, 0) as never, 1000);
    expect(s.inputTokens).toBe(1);
    expect(s.cacheReadTokens).toBe(999);
  });

  it('input 向上取整、读取四舍五入、写入取余数', () => {
    // profile 200 token(input 21、read 120、write 59)放大到 1000:比例 ×5。
    const s = scaleCacheSimSplit(split(21, 120, 59) as never, 1000);
    expect(s.inputTokens).toBe(105);
    expect(s.cacheReadTokens).toBe(600);
    expect(s.cacheWriteTokens).toBe(295);
  });

  it('input 的小数向上取整,不是四舍五入', () => {
    // 1 / 999 × 1000 = 1.001 → 2(四舍五入会得 1);3 / 300 × 1000 = 10 正好整除。
    expect(scaleCacheSimSplit(split(1, 998, 0) as never, 1000).inputTokens).toBe(2);
    expect(scaleCacheSimSplit(split(3, 297, 0) as never, 1000).inputTokens).toBe(10);
    // 2 / 3 × 10 = 6.67 → 7。
    expect(scaleCacheSimSplit(split(2, 1, 0) as never, 10).inputTokens).toBe(7);
  });

  it('为 0 的字段位置只由快照决定,不随总量漂移', () => {
    const noRead = split(400, 0, 600);
    for (const total of [12, 500, 40_000]) {
      const s = scaleCacheSimSplit(noRead as never, total);
      expect(s.cacheReadTokens, `总量 ${total}`).toBe(0);
      expect(s.cacheWriteTokens).toBeGreaterThan(0);
    }
    const noWrite = split(400, 600, 0);
    for (const total of [12, 500, 40_000]) {
      const s = scaleCacheSimSplit(noWrite as never, total);
      expect(s.cacheWriteTokens, `总量 ${total}`).toBe(0);
      expect(s.cacheReadTokens).toBeGreaterThan(0);
    }
  });

  it('总量为 0 时全算 input,不做除法', () => {
    const s = scaleCacheSimSplit(split(400, 600, 0) as never, 0);
    expect(s).toMatchObject({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  it('profile 总量为 0 时全算 input', () => {
    const s = scaleCacheSimSplit(split(0, 0, 0) as never, 500);
    expect(s).toMatchObject({ inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
});

describe('cache_creation 按声明的 TTL 拆 5m / 1h', () => {
  it('一个 1h 断点 + 一个 5m 断点,各自覆盖的那段分别记账', () => {
    initCacheSim({ mode: 'prefix' });
    const snap = snapshot({
      model: MODEL,
      max_tokens: 64,
      system: [{ type: 'text', text: LONG, cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: LONG, cache_control: MARK }] },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'and now?' },
      ],
    });
    expect(snap.writeByTtl.ephemeral1h).toBeGreaterThan(0);
    expect(snap.writeByTtl.ephemeral5m).toBeGreaterThan(0);
    expect(snap.writeByTtl.ephemeral1h + snap.writeByTtl.ephemeral5m).toBe(
      snap.split.cacheWriteTokens,
    );

    const scaled = scaleCacheSimSplit(snap, 10_000);
    expect(scaled.cacheCreation.ephemeral5m + scaled.cacheCreation.ephemeral1h).toBe(
      scaled.cacheWriteTokens,
    );
    expect(scaled.cacheCreation.ephemeral1h).toBeGreaterThan(0);
  });

  it('只有 5m 断点时 1h 为 0', () => {
    initCacheSim({ mode: 'prefix' });
    const scaled = scaleCacheSimSplit(snapshot(body(1)), 10_000);
    expect(scaled.cacheCreation.ephemeral1h).toBe(0);
    expect(scaled.cacheCreation.ephemeral5m).toBe(scaled.cacheWriteTokens);
  });
});

describe('profile 返回 skip 时不模拟', () => {
  it('非 Claude 模型 / 坏请求体都拿不到快照', () => {
    initCacheSim({ mode: 'prefix' });
    expect(buildCacheSimSnapshot({ ...body(1), model: 'gpt-5.6-sol' }, 'system')).toBeUndefined();
    expect(buildCacheSimSnapshot({ model: MODEL }, 'system')).toBeUndefined();
  });

  it('skip 的原因能拿到,供请求日志记一列', () => {
    initCacheSim({ mode: 'prefix' });
    expect(__testing__.planReason({ ...body(1), model: 'gpt-5.6-sol' })).toBe('unsupported_model');
    expect(__testing__.planReason(body(1))).toBe('prefix');
  });
});
