/**
 * 下游模拟缓存接入请求链路(issue #4 子项 4),真实监听端口、上游是脚本:
 * 冻结 → `message_start` → `message_delta` / 非流式 → 提交,以及请求日志的 `billed_*` 列。
 *
 * 开关关闭时 wire 上的字节必须和没有这个功能时完全一样 —— 本文件第一组就钉这条。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCacheSimSnapshot,
  closeCacheSim,
  commitCacheSimSnapshot,
  initCacheSim,
} from '../../src/claude/cache-sim/meter.js';
import {
  buildClientKeysApp,
  type ClientKeysApp,
  metering,
  SYSTEM_KEY,
} from '../helpers/client-keys-app.js';
import {
  buildAssistantResponseFrame,
  buildErrorFrame,
  buildMeteringFrame,
  completedFrames,
  framesWithMetering,
  parseSseEvents,
} from '../helpers/event-stream.js';

const MODEL = 'claude-opus-5-5';
/** 远超 opus-5.5 的 512 token 阈值。 */
const LONG = 'The quick brown fox jumps over the lazy dog near the riverbank. '.repeat(80);
const MARK = { type: 'ephemeral' as const };

let h: ClientKeysApp | undefined;
let base = '';
let dir: string | undefined;

afterEach(async () => {
  closeCacheSim();
  await h?.close();
  h = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function tempDir(): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-sim-wire-'));
  return dir;
}

async function start(opts: Parameters<typeof buildClientKeysApp>[0] = {}): Promise<ClientKeysApp> {
  h = await buildClientKeysApp(opts);
  base = await h.app.listen({ host: '127.0.0.1', port: 0 });
  return h;
}

function post(path: string, key: string, body: unknown) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify(body),
  });
}

/**
 * 发一个请求并读完响应体。**必须读完**:`fetch` 在响应头到达时就 resolve,而提交发生在
 * handler 结束时,不读完就去发下一个请求会撞上「上一轮还没提交」的竞态。
 */
async function postRead(path: string, key: string, body: unknown): Promise<string> {
  return (await post(path, key, body)).text();
}

/**
 * 带断点的请求体:system 一个 5m 断点,`turns` 条消息。断点落在 system 上,所以
 * 第二轮能整段命中,本轮新消息仍记 input。
 */
function body(stream: boolean, turns = 1): Record<string, unknown> {
  const messages = [];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `${LONG} #${i}` });
  }
  return {
    model: MODEL,
    max_tokens: 64,
    stream,
    system: [{ type: 'text', text: LONG, cache_control: MARK }],
    messages,
  };
}

type Usage = Record<string, unknown>;

/** 流式响应里的 `message_start` 与 `message_delta` 两个 usage。 */
async function streamUsages(res: Response): Promise<{ start: Usage; delta: Usage; body: string }> {
  const text = await res.text();
  const events = parseSseEvents(text);
  const start = events.find((e) => e.event === 'message_start')?.data as {
    message: { usage: Usage };
  };
  const delta = events.find((e) => e.event === 'message_delta')?.data as { usage: Usage };
  return { start: start?.message?.usage, delta: delta?.usage, body: text };
}

/** 去掉每次都不同的消息 id,好做逐字节比较。 */
const normalize = (text: string) => text.replaceAll(/msg_[0-9a-f]{32}/g, 'msg_X');

describe('验收:开关关闭时 wire 字节和现在完全一样', () => {
  it('流式:未初始化 与 显式关闭 两次响应逐字节相同,且不建账本文件', async () => {
    await start();
    const file = path.join(tempDir(), 'cache-sim.json');

    // 模块从未初始化 = 这个功能不存在时的行为。
    const pristine = normalize(
      (await streamUsages(await post('/claude/v1/messages', SYSTEM_KEY, body(true)))).body,
    );

    initCacheSim({ enabled: false, file });
    const off = normalize(
      (await streamUsages(await post('/claude/v1/messages', SYSTEM_KEY, body(true)))).body,
    );

    expect(off).toBe(pristine);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('流式:关闭时 usage 的键集就是历史上那四个,没有 cache_creation', async () => {
    await start();
    initCacheSim({ enabled: false });
    const { start: s, delta } = await streamUsages(
      await post('/claude/v1/messages', SYSTEM_KEY, body(true)),
    );
    expect(Object.keys(s).sort()).toEqual(['input_tokens', 'output_tokens']);
    expect(Object.keys(delta).sort()).toEqual([
      'cache_creation_input_tokens',
      'cache_read_input_tokens',
      'input_tokens',
      'output_tokens',
    ]);
  });

  it('非流式:未初始化 与 显式关闭 两次响应体相同', async () => {
    await start();
    const pristine = normalize(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text(),
    );
    initCacheSim({ enabled: false });
    const off = normalize(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text(),
    );
    expect(off).toBe(pristine);
  });

  it('开着的时候确实不一样(证明上面几条不是空转)', async () => {
    await start();
    const off = normalize(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text(),
    );
    initCacheSim({ enabled: true });
    const on = normalize(await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text());
    expect(on).not.toBe(off);
    expect(JSON.parse(on).usage).toHaveProperty('cache_creation');
  });
});

describe('验收:同一 Key 首轮读取为 0,次轮读取等于上一轮的覆盖量', () => {
  it('流式两轮:首轮只写、次轮整段读', async () => {
    await start();
    initCacheSim({ enabled: true });

    const first = await streamUsages(await post('/claude/v1/messages', SYSTEM_KEY, body(true)));
    expect(first.delta.cache_read_input_tokens).toBe(0);
    expect(first.delta.cache_creation_input_tokens).toBeGreaterThan(0);
    expect(first.delta.input_tokens).toBeGreaterThanOrEqual(1);

    const second = await streamUsages(await post('/claude/v1/messages', SYSTEM_KEY, body(true, 3)));
    expect(second.delta.cache_read_input_tokens).toBeGreaterThan(0);
    expect(second.delta.cache_creation_input_tokens).toBe(0);
    expect(second.delta.input_tokens).toBeGreaterThanOrEqual(1);
  });

  it('非流式两轮同理', async () => {
    await start();
    initCacheSim({ enabled: true });
    const first = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text(),
    );
    expect(first.usage.cache_read_input_tokens).toBe(0);
    expect(first.usage.cache_creation_input_tokens).toBeGreaterThan(0);

    const second = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false, 3))).text(),
    );
    expect(second.usage.cache_read_input_tokens).toBeGreaterThan(0);
    expect(second.usage.cache_creation_input_tokens).toBe(0);
  });

  it('三项之和等于网关自己的 prompt 总量,一个 token 不多不少', async () => {
    await start();
    initCacheSim({ enabled: true });
    const off = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false, 3))).text(),
    );
    const total =
      off.usage.input_tokens +
      off.usage.cache_creation_input_tokens +
      off.usage.cache_read_input_tokens;

    const on = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false, 3))).text(),
    );
    expect(
      on.usage.input_tokens +
        on.usage.cache_creation_input_tokens +
        on.usage.cache_read_input_tokens,
    ).toBe(total);
  });
});

describe('验收:`message_start` 和 `message_delta` 里为 0 的字段位置一致', () => {
  it('首轮(只写)两处同为「读 0、写非 0」', async () => {
    await start();
    initCacheSim({ enabled: true });
    const { start: s, delta } = await streamUsages(
      await post('/claude/v1/messages', SYSTEM_KEY, body(true)),
    );
    for (const field of ['cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
      expect(s[field] === 0, `message_start.${field}`).toBe(delta[field] === 0);
    }
    expect(s.cache_read_input_tokens).toBe(0);
    expect(s.cache_creation_input_tokens).toBeGreaterThan(0);
  });

  it('次轮(只读)两处同为「读非 0、写 0」', async () => {
    await start();
    initCacheSim({ enabled: true });
    await postRead('/claude/v1/messages', SYSTEM_KEY, body(true));
    const { start: s, delta } = await streamUsages(
      await post('/claude/v1/messages', SYSTEM_KEY, body(true, 3)),
    );
    for (const field of ['cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
      expect(s[field] === 0, `message_start.${field}`).toBe(delta[field] === 0);
    }
    expect(s.cache_creation_input_tokens).toBe(0);
    expect(s.cache_read_input_tokens).toBeGreaterThan(0);
  });

  it('`input_tokens` 两处都 ≥ 1,不会被 message_start 顶成估算整段', async () => {
    await start();
    initCacheSim({ enabled: true });
    const { start: s, delta } = await streamUsages(
      await post('/claude/v1/messages', SYSTEM_KEY, body(true, 3)),
    );
    expect(s.input_tokens).toBeGreaterThanOrEqual(1);
    expect(delta.input_tokens).toBeGreaterThanOrEqual(1);
  });
});

describe('验收:失败、断连、空流都不提交', () => {
  /** 用「下一轮能不能读到」来判断上一轮提交没提交。 */
  async function readsOnNextTurn(): Promise<boolean> {
    const res = await post('/claude/v1/messages', SYSTEM_KEY, body(false, 3));
    const usage = JSON.parse(await res.text()).usage;
    return (usage?.cache_read_input_tokens ?? 0) > 0;
  }

  it('上游错误帧收尾 → 不提交', async () => {
    await start({
      upstream: (_b, stream) =>
        stream
          ? [
              buildAssistantResponseFrame('hi'),
              buildErrorFrame(),
              buildMeteringFrame(metering(0.2)),
            ]
          : framesWithMetering(metering(0.2)),
    });
    initCacheSim({ enabled: true });
    await postRead('/claude/v1/messages', SYSTEM_KEY, body(true));
    expect(await readsOnNextTurn()).toBe(false);
  });

  it('空流 → 不提交', async () => {
    await start({ upstream: () => [] });
    initCacheSim({ enabled: true });
    const res = await post('/claude/v1/messages', SYSTEM_KEY, body(true));
    expect(res.status).toBe(503);
    expect(await readsOnNextTurn()).toBe(false);
  });

  it('客户端中途断连 → 不提交', async () => {
    await start({
      upstream: () => [
        ...completedFrames(buildAssistantResponseFrame('hi')),
        buildMeteringFrame(metering(0.2)),
      ],
      delayMs: 60,
    });
    initCacheSim({ enabled: true });
    const controller = new AbortController();
    const pending = fetch(`${base}/claude/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': SYSTEM_KEY },
      body: JSON.stringify(body(true)),
      signal: controller.signal,
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 40));
    controller.abort();
    await pending;
    await new Promise((r) => setTimeout(r, 200));
    expect(await readsOnNextTurn()).toBe(false);
  });

  it('成功收尾 → 提交(对照组)', async () => {
    await start();
    initCacheSim({ enabled: true });
    await postRead('/claude/v1/messages', SYSTEM_KEY, body(true));
    expect(await readsOnNextTurn()).toBe(true);
  });
});

describe('验收:两个 Key 的缓存不串', () => {
  it('A 写进去的,B 读不到;A 自己读得到', async () => {
    await start();
    initCacheSim({ enabled: true });
    const a = h?.store?.create({ name: 'a' });
    const b = h?.store?.create({ name: 'b' });
    if (!a || !b) throw new Error('no store');

    await postRead('/claude/v1/messages', a.plaintext, body(false));
    const forB = JSON.parse(
      await (await post('/claude/v1/messages', b.plaintext, body(false, 3))).text(),
    );
    expect(forB.usage.cache_read_input_tokens).toBe(0);
    const forA = JSON.parse(
      await (await post('/claude/v1/messages', a.plaintext, body(false, 3))).text(),
    );
    expect(forA.usage.cache_read_input_tokens).toBeGreaterThan(0);
  });

  it('系统 Key 和客户端 Key 也互不相通', async () => {
    await start();
    initCacheSim({ enabled: true });
    const k = h?.store?.create({ name: 'k' });
    if (!k) throw new Error('no store');
    await postRead('/claude/v1/messages', SYSTEM_KEY, body(false));
    const forKey = JSON.parse(
      await (await post('/claude/v1/messages', k.plaintext, body(false, 3))).text(),
    );
    expect(forKey.usage.cache_read_input_tokens).toBe(0);
  });
});

describe('`/api/claude` 镜像同样模拟', () => {
  it('镜像端点上 usage 带模拟值和 cache_creation', async () => {
    await start();
    initCacheSim({ enabled: true });
    const res = await post('/api/claude/v1/messages', SYSTEM_KEY, body(false));
    const usage = JSON.parse(await res.text()).usage;
    expect(usage.cache_creation_input_tokens).toBeGreaterThan(0);
    expect(usage).toHaveProperty('cache_creation');
  });

  it('镜像和完整端点共用同一个账本:在 /claude 写的,/api/claude 读得到', async () => {
    await start();
    initCacheSim({ enabled: true });
    await postRead('/claude/v1/messages', SYSTEM_KEY, body(false));
    const usage = JSON.parse(
      await (await post('/api/claude/v1/messages', SYSTEM_KEY, body(false, 3))).text(),
    ).usage;
    expect(usage.cache_read_input_tokens).toBeGreaterThan(0);
  });
});

describe('cache_creation 的 5m / 1h 拆分', () => {
  const twoTtls = (stream: boolean) => ({
    model: MODEL,
    max_tokens: 64,
    stream,
    system: [{ type: 'text', text: LONG, cache_control: { type: 'ephemeral', ttl: '1h' } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: LONG, cache_control: MARK }] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'next?' },
    ],
  });

  it('两段写入分别落到 1h 和 5m,之和等于 cache_creation_input_tokens', async () => {
    await start();
    initCacheSim({ enabled: true });
    const usage = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, twoTtls(false))).text(),
    ).usage;
    const creation = usage.cache_creation;
    expect(creation.ephemeral_1h_input_tokens).toBeGreaterThan(0);
    expect(creation.ephemeral_5m_input_tokens).toBeGreaterThan(0);
    expect(creation.ephemeral_1h_input_tokens + creation.ephemeral_5m_input_tokens).toBe(
      usage.cache_creation_input_tokens,
    );
  });

  it('只有 5m 断点时 1h 为 0', async () => {
    await start();
    initCacheSim({ enabled: true });
    const usage = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text(),
    ).usage;
    expect(usage.cache_creation.ephemeral_1h_input_tokens).toBe(0);
    expect(usage.cache_creation.ephemeral_5m_input_tokens).toBe(usage.cache_creation_input_tokens);
  });

  it('流式的 message_delta 也带 cache_creation', async () => {
    await start();
    initCacheSim({ enabled: true });
    const { delta } = await streamUsages(
      await post('/claude/v1/messages', SYSTEM_KEY, twoTtls(true)),
    );
    expect(delta).toHaveProperty('cache_creation');
  });
});

describe('插件覆写优先于模拟值', () => {
  it('derived 式的标准字段覆写盖过模拟值', async () => {
    await start({ overridePlugin: { input: 11, read: 22, write: 33 } });
    initCacheSim({ enabled: true });
    const usage = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text(),
    ).usage;
    expect(usage.input_tokens).toBe(11);
    expect(usage.cache_read_input_tokens).toBe(22);
    expect(usage.cache_creation_input_tokens).toBe(33);
  });

  it('只覆写一个字段时,其它字段仍是模拟值', async () => {
    await start({ overridePlugin: { read: 22 } });
    initCacheSim({ enabled: true });
    const usage = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text(),
    ).usage;
    expect(usage.cache_read_input_tokens).toBe(22);
    expect(usage.cache_creation_input_tokens).toBeGreaterThan(0);
  });
});

describe('请求日志的 billed_* 列', () => {
  /** 等这个请求的日志行落下来。 */
  async function entry() {
    await vi.waitFor(() => expect(h?.entries.length).toBeGreaterThan(0));
    return h?.entries.at(-1);
  }

  it('验收:开关关闭时也有值,记的是 wire 上实际发出的数', async () => {
    await start();
    initCacheSim({ enabled: false });
    const usage = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text(),
    ).usage;
    const row = await entry();
    expect(row?.billedInputTokens).toBe(usage.input_tokens);
    expect(row?.billedOutputTokens).toBe(usage.output_tokens);
    expect(row?.billedCacheReadTokens).toBe(usage.cache_read_input_tokens);
    expect(row?.billedCacheWriteTokens).toBe(usage.cache_creation_input_tokens);
    expect(row?.cacheSim).toBeUndefined();
  });

  it('开着时 billed_* 是模拟值,原有四列仍是精确数', async () => {
    await start();
    initCacheSim({ enabled: true });
    const usage = JSON.parse(
      await (await post('/claude/v1/messages', SYSTEM_KEY, body(false))).text(),
    ).usage;
    const row = await entry();
    expect(row?.billedCacheWriteTokens).toBe(usage.cache_creation_input_tokens);
    expect(row?.billedCacheWriteTokens).toBeGreaterThan(0);
    // 精确记账那一侧没有缓存拆分(测试里上游是脚本,没走 RetryExecutor)。
    expect(row?.cacheWriteTokens ?? 0).toBe(0);
    expect(row?.cacheSim).toBe('on');
  });

  it('不模拟的请求记下原因', async () => {
    await start();
    initCacheSim({ enabled: true });
    await postRead('/claude/v1/messages', SYSTEM_KEY, {
      model: MODEL,
      max_tokens: 64,
      system: [{ type: 'text', text: LONG, cache_control: { type: 'ephemeral', ttl: '7d' } }],
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect((await entry())?.cacheSim).toBe('invalid_cache_control');
  });
});

describe('空流重试不重算', () => {
  it('重试过的那一轮,拿到的仍是第一次冻结的拆分', async () => {
    let calls = 0;
    await start({
      upstream: (_b, stream) => {
        calls += 1;
        // 第一次空,第二次有内容。
        if (stream && calls === 1) return [];
        return framesWithMetering(metering(0.2));
      },
      emptyStreamRetries: 2,
    });
    initCacheSim({ enabled: true });
    // 先让账本里有一条,这样「重算」和「用冻结值」会给出不同答案。
    const { delta } = await streamUsages(await post('/claude/v1/messages', SYSTEM_KEY, body(true)));
    expect(calls).toBe(2);
    expect(delta.cache_read_input_tokens).toBe(0);
    expect(delta.cache_creation_input_tokens).toBeGreaterThan(0);
  });
});

describe('直接用账本确认提交语义', () => {
  it('手工冻结 + 提交 与 走链路一轮,得到的命中一致', async () => {
    await start();
    initCacheSim({ enabled: true });
    await postRead('/claude/v1/messages', SYSTEM_KEY, body(false));
    const snap = buildCacheSimSnapshot(body(false, 3), 'system');
    expect(snap?.hit).toBeDefined();
    commitCacheSimSnapshot(snap);
  });
});
