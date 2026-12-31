/**
 * 多 Key 用量累加(issue #4 子项 1),真实监听端口,上游是脚本:
 * - 流式、非流式成功,带 Metering 的错误收尾,断连:都累加 credits;调用次数和 token 按
 *   成功 / 失败分两栏。
 * - 两个 Key 并发请求,用量不串。
 * - 请求日志带 `client_key_id`。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientKeyUsage } from '../../src/keys/client-key-store.js';
import {
  type BuildOptions,
  buildClientKeysApp,
  type ClientKeysApp,
  metering,
  SYSTEM_KEY,
} from '../helpers/client-keys-app.js';
import {
  buildAssistantResponseFrame,
  buildErrorFrame,
  buildMetadataFrame,
  buildMeteringFrame,
  framesWithMetering,
} from '../helpers/event-stream.js';

let h: ClientKeysApp | undefined;
let base = '';

afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function start(opts: BuildOptions = {}): Promise<ClientKeysApp> {
  h = await buildClientKeysApp(opts);
  base = await h.app.listen({ host: '127.0.0.1', port: 0 });
  return h;
}

function newKey(name = 'k'): { id: string; plaintext: string } {
  const created = h?.store?.create({ name });
  if (!created) throw new Error('no store');
  return { id: created.key.id, plaintext: created.plaintext };
}

function post(path: string, key: string, body: unknown, init: RequestInit = {}) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify(body),
    ...init,
  });
}

const messages = (stream: boolean, text = 'hi') => ({
  model: 'claude-opus-5-5',
  max_tokens: 64,
  stream,
  messages: [{ role: 'user', content: text }],
});

function usage(id: string): ClientKeyUsage {
  const u = h?.store?.get(id)?.usage;
  if (!u) throw new Error('no key');
  return u;
}

/** Waits until the key has `n` finished calls (committed when the response closes). */
async function calls(id: string, n: number): Promise<ClientKeyUsage> {
  await vi.waitFor(() => {
    const u = usage(id);
    expect(u.ok.requests + u.failed.requests).toBe(n);
  });
  return usage(id);
}

describe('client key usage', () => {
  it('streamed success: credits and the call go to ok, with tokens', async () => {
    await start();
    const k = newKey();
    const res = await post('/claude/v1/messages', k.plaintext, messages(true));
    expect(res.status).toBe(200);
    await res.text();
    const u = await calls(k.id, 1);
    expect(u.credits).toBe(0.25);
    expect(u.ok.requests).toBe(1);
    expect(u.ok.outputTokens).toBeGreaterThan(0);
    expect(u.ok.inputTokens + u.ok.cacheReadTokens + u.ok.cacheWriteTokens).toBeGreaterThan(0);
    expect(u.failed).toMatchObject({ requests: 0, outputTokens: 0 });
  });

  it('non-stream success on all three protocols adds up', async () => {
    await start();
    const k = newKey();
    expect((await post('/claude/v1/messages', k.plaintext, messages(false))).status).toBe(200);
    const chat = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] };
    expect((await post('/openai/v1/chat/completions', k.plaintext, chat)).status).toBe(200);
    const resp = { model: 'claude-opus-5-5', input: 'hi' };
    expect((await post('/api/openai/v1/responses', k.plaintext, resp)).status).toBe(200);
    const u = await calls(k.id, 3);
    expect(u.credits).toBeCloseTo(0.75, 10);
    expect(u.ok.requests).toBe(3);
    expect(u.failed.requests).toBe(0);
  });

  it('an error after a Metering frame still bills credits; the call goes to failed', async () => {
    const errorTail = () => [
      buildAssistantResponseFrame('partial'),
      buildMeteringFrame(metering(0.5)),
      buildErrorFrame('ValidationException', 'boom'),
    ];
    await start({ upstream: errorTail });
    const k = newKey();
    const nonStream = await post('/claude/v1/messages', k.plaintext, messages(false));
    expect(nonStream.status).toBeGreaterThanOrEqual(500);
    const stream = await post('/claude/v1/messages', k.plaintext, messages(true));
    const text = await stream.text();
    // 流式:已提交后出错 = 200 + 带内 error 事件
    expect(stream.status === 200 ? text : 'error').toContain('error');
    const u = await calls(k.id, 2);
    expect(u.credits).toBe(1);
    expect(u.failed.requests).toBe(2);
    expect(u.ok.requests).toBe(0);
    // 已计费的失败请求的 token 记在 failed 栏
    expect(
      u.failed.inputTokens + u.failed.cacheReadTokens + u.failed.cacheWriteTokens,
    ).toBeGreaterThan(0);
    expect(u.ok).toMatchObject({ inputTokens: 0, outputTokens: 0 });
  });

  it('a failure before any billing counts the call as failed with no credits', async () => {
    await start({ upstream: () => [buildErrorFrame('ValidationException', 'boom')] });
    const k = newKey();
    await post('/claude/v1/messages', k.plaintext, messages(false));
    // 请求体校验失败也是一次失败调用
    await post('/claude/v1/messages', k.plaintext, { model: 'claude-opus-5-5', messages: 'x' });
    const u = await calls(k.id, 2);
    expect(u.credits).toBe(0);
    expect(u.failed.requests).toBe(2);
  });

  it('a client disconnect mid-stream still bills the drained credits; the call goes to failed', async () => {
    const frames = [
      buildAssistantResponseFrame('part one '),
      buildAssistantResponseFrame('part two '),
      buildAssistantResponseFrame('part three'),
      buildMetadataFrame(),
      buildMeteringFrame(metering(0.25)),
    ];
    await start({ upstream: () => frames, delayMs: 80 });
    const k = newKey();
    const abort = new AbortController();
    const res = await post('/claude/v1/messages', k.plaintext, messages(true), {
      signal: abort.signal,
    });
    await res.body?.getReader().read();
    abort.abort();
    const u = await calls(k.id, 1);
    expect(u.credits).toBe(0.25);
    expect(u.failed.requests).toBe(1);
    expect(u.failed.outputTokens).toBeGreaterThan(0);
    expect(u.ok.requests).toBe(0);
  });

  it('two keys in parallel: each gets only its own usage', async () => {
    // 上游按请求内容决定计费:alpha 0.25、beta 0.5;慢流让两个 Key 的请求交错
    await start({
      upstream: (body) =>
        framesWithMetering(metering(body.includes('alpha') ? 0.25 : 0.5), 'hello'),
      delayMs: 15,
    });
    const a = newKey('a');
    const b = newKey('b');
    const reqs: Promise<Response>[] = [];
    for (let i = 0; i < 4; i++) {
      reqs.push(post('/claude/v1/messages', a.plaintext, messages(true, 'alpha')));
      reqs.push(post('/claude/v1/messages', b.plaintext, messages(i % 2 === 0, 'beta')));
      reqs.push(post('/claude/v1/messages', SYSTEM_KEY, messages(true, 'alpha')));
    }
    for (const r of await Promise.all(reqs)) {
      expect(r.status).toBe(200);
      await r.text();
    }
    const ua = await calls(a.id, 4);
    const ub = await calls(b.id, 4);
    expect(ua.credits).toBeCloseTo(1, 10);
    expect(ub.credits).toBeCloseTo(2, 10);
    expect(ua.ok.requests).toBe(4);
    expect(ub.ok.requests).toBe(4);
  });

  it('request log rows carry the client key id; system key rows have none', async () => {
    await start();
    const k = newKey();
    await (await post('/claude/v1/messages', k.plaintext, messages(false))).text();
    await (await post('/claude/v1/messages', SYSTEM_KEY, messages(false))).text();
    await vi.waitFor(() => expect(h?.entries).toHaveLength(2));
    expect(h?.entries.map((e) => e.clientKeyId)).toEqual([k.id, undefined]);
  });

  it('a key over its limit after a request is refused on the next one', async () => {
    await start();
    const { key, plaintext } = h?.store?.create({ name: 'capped', creditLimit: 0.25 }) ?? {};
    expect((await post('/claude/v1/messages', plaintext as string, messages(false))).status).toBe(
      200,
    );
    await calls(key?.id as string, 1);
    const next = await post('/claude/v1/messages', plaintext as string, messages(false));
    expect(next.status).toBe(402);
    expect(h?.upstreamBodies).toHaveLength(1);
  });
});
