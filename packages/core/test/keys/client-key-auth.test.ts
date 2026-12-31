/**
 * 多 Key 鉴权与超限(issue #4 子项 1):
 * - 未知 Key、停用的 Key → 401;系统 Key 照旧。
 * - 已用 ≥ 上限 → 402 `billing_error`,四个前缀下的三条计费路由都拦、不打上游;`/models`、
 *   `count_tokens` 不拦。文案中性。
 * - 非系统 Key 强制剥掉插件扩展字段;`/kiro/usage` 只认系统 Key。
 * - 不传 Key 存储(单凭据模式,或号池没有管理密钥)时,行为和以前一样。
 */

import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  billedRoutes,
  buildClientKeysApp,
  type ClientKeysApp,
  PREFIXES,
  SYSTEM_KEY,
} from '../helpers/client-keys-app.js';

let h: ClientKeysApp | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

function inject(method: 'GET' | 'POST', url: string, key: string, payload?: unknown) {
  if (!h) throw new Error('no app');
  return h.app.inject({
    method,
    url,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

const countTokensBody = {
  model: 'claude-opus-5-5',
  messages: [{ role: 'user', content: 'hi' }],
};

describe('client key authentication', () => {
  it('unknown and disabled keys get 401 on every model route; enabled keys and the system key pass', async () => {
    h = await buildClientKeysApp();
    const store = h.store;
    if (!store) throw new Error('no store');
    const enabled = store.create({ name: 'on' });
    const disabled = store.create({ name: 'off' });
    store.patch(disabled.key.id, { enabled: false });

    for (const { url, payload } of billedRoutes()) {
      for (const bad of ['sk-unknown', disabled.plaintext, `${enabled.plaintext}x`]) {
        const res = await inject('POST', url, bad, payload);
        expect(res.statusCode, `${url} ${bad.slice(0, 6)}`).toBe(401);
        expect(res.json().error.type).toBe('authentication_error');
      }
      expect((await inject('POST', url, enabled.plaintext, payload)).statusCode, url).toBe(200);
      expect((await inject('POST', url, SYSTEM_KEY, payload)).statusCode, url).toBe(200);
    }
    for (const prefix of PREFIXES) {
      expect((await inject('GET', `${prefix}/models`, disabled.plaintext)).statusCode).toBe(401);
      expect((await inject('GET', `${prefix}/models`, enabled.plaintext)).statusCode).toBe(200);
    }
    // 认证失败的请求不到上游
    expect(h.upstreamBodies).toHaveLength(billedRoutes().length * 2);
  });

  it('refuses a resolved key without a usable id, as a backstop to the store validation', async () => {
    h = await buildClientKeysApp();
    const store = h.store;
    if (!store) throw new Error('no store');
    const { key, plaintext } = store.create({ name: 'a' });
    // store 的校验挡在 load() 上,这里直接把 id 弄坏,确认鉴权自己也不放行
    (key as { id: string }).id = '';
    const [route] = billedRoutes();
    if (!route) throw new Error('no route');
    const res = await inject('POST', route.url, plaintext, route.payload);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.type).toBe('authentication_error');
    expect(h.upstreamBodies).toHaveLength(0);
    expect(h.contexts.at(-1)?.clientKey).toBeUndefined();
  });

  it('marks the request with the key id; the system key leaves it unset', async () => {
    h = await buildClientKeysApp();
    const { key, plaintext } = h.store?.create({ name: 'a' }) ?? {};
    await inject('GET', '/claude/v1/models', plaintext as string);
    await inject('GET', '/claude/v1/models', SYSTEM_KEY);
    expect(h.contexts.map((c) => c.clientKey?.id)).toEqual([key?.id, undefined]);
  });
});

describe('client key credit limit', () => {
  it('402 billing_error on all billed routes under all four prefixes, before the upstream', async () => {
    h = await buildClientKeysApp();
    const store = h.store;
    if (!store) throw new Error('no store');
    const { key, plaintext } = store.create({ name: 'capped', creditLimit: 1 });
    store.addUsage(key.id, { credits: 1 });

    for (const { url, payload } of billedRoutes()) {
      for (const stream of [false, true]) {
        const res = await inject('POST', url, plaintext, { ...payload, stream });
        expect(res.statusCode, url).toBe(402);
        const body = res.json() as { error: { type: string; message: string } };
        expect(body.error.type).toBe('billing_error');
        expect(body.error.message).toMatch(/limit/i);
        // 中性:不提后端、上游、credits,不带 Key 的任何部分和额度数字
        expect(res.payload).not.toMatch(/kiro|aws|upstream|credit|sk-/i);
        expect(res.payload).not.toContain(key.id);
        expect(res.payload).not.toContain(key.prefix);
      }
    }
    expect(h.upstreamBodies).toHaveLength(0);

    for (const prefix of PREFIXES) {
      expect((await inject('GET', `${prefix}/models`, plaintext)).statusCode, prefix).toBe(200);
    }
    for (const prefix of ['/claude/v1', '/api/claude/v1']) {
      const res = await inject(
        'POST',
        `${prefix}/messages/count_tokens`,
        plaintext,
        countTokensBody,
      );
      expect(res.statusCode, prefix).toBe(200);
    }
    // 被拒的请求不计调用次数
    expect(store.get(key.id)?.usage.failed.requests).toBe(0);
    expect(store.get(key.id)?.usage.ok.requests).toBe(0);
  });

  it('under the limit the request goes through; the system key has no limit', async () => {
    h = await buildClientKeysApp();
    const { key, plaintext } = h.store?.create({ name: 'capped', creditLimit: 1 }) ?? {};
    h.store?.addUsage(key?.id as string, { credits: 0.99 });
    const [route] = billedRoutes();
    if (!route) throw new Error('no route');
    expect((await inject('POST', route.url, plaintext as string, route.payload)).statusCode).toBe(
      200,
    );
    expect((await inject('POST', route.url, SYSTEM_KEY, route.payload)).statusCode).toBe(200);
  });

  it('records the 402 in the request log under the key', async () => {
    h = await buildClientKeysApp();
    const { key, plaintext } = h.store?.create({ name: 'capped', creditLimit: 0 }) ?? {};
    const [route] = billedRoutes();
    if (!route) throw new Error('no route');
    await inject('POST', route.url, plaintext as string, route.payload);
    expect(h.entries).toHaveLength(1);
    expect(h.entries[0]).toMatchObject({
      status: 402,
      errorType: 'billing_error',
      clientKeyId: key?.id,
    });
  });
});

describe('client keys and plugin data', () => {
  it('non-system keys never see plugin usage extensions; the system key still does', async () => {
    h = await buildClientKeysApp({ extensionPlugin: true });
    const { plaintext } = h.store?.create({ name: 'a' }) ?? {};
    const [route] = billedRoutes();
    if (!route) throw new Error('no route');
    const asClient = await inject(
      'POST',
      '/claude/v1/messages',
      plaintext as string,
      route.payload,
    );
    const asSystem = await inject('POST', '/claude/v1/messages', SYSTEM_KEY, route.payload);
    expect(asClient.statusCode).toBe(200);
    expect(asClient.json().usage.kiro_metering).toBeUndefined();
    expect(asSystem.json().usage.kiro_metering).toEqual({ pool_used: 123 });

    const chat = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] };
    const chatClient = await inject(
      'POST',
      '/openai/v1/chat/completions',
      plaintext as string,
      chat,
    );
    expect(chatClient.json().usage.kiro_metering).toBeUndefined();
    const chatSystem = await inject('POST', '/openai/v1/chat/completions', SYSTEM_KEY, chat);
    expect(chatSystem.json().usage.kiro_metering).toEqual({ pool_used: 123 });
  });

  it('/kiro/usage answers the system key only', async () => {
    h = await buildClientKeysApp();
    const { plaintext } = h.store?.create({ name: 'a' }) ?? {};
    expect((await inject('GET', '/kiro/usage', plaintext as string)).statusCode).toBe(401);
    expect(h.usageLimitsCalls).toBe(0);
    expect((await inject('GET', '/kiro/usage', SYSTEM_KEY)).statusCode).toBe(200);
    expect(h.usageLimitsCalls).toBe(1);
  });
});

describe('only the system key configured', () => {
  for (const withStore of [false, true]) {
    it(`behaves as before (${withStore ? 'pool + admin key, no key file' : 'no key store'})`, async () => {
      h = await buildClientKeysApp({ withStore, extensionPlugin: true });
      for (const { url, payload } of billedRoutes()) {
        const res = await inject('POST', url, SYSTEM_KEY, payload);
        expect(res.statusCode, url).toBe(200);
        expect((await inject('POST', url, 'sk-other', payload)).statusCode, url).toBe(401);
      }
      // 完整 wire 端点照旧带插件扩展
      const [route] = billedRoutes();
      const res = await inject('POST', '/claude/v1/messages', SYSTEM_KEY, route?.payload);
      expect(res.json().usage.kiro_metering).toEqual({ pool_used: 123 });
      expect(h.contexts.every((c) => c.clientKey === undefined)).toBe(true);
      expect(h.entries.every((e) => e.clientKeyId === undefined)).toBe(true);
      expect(fs.existsSync(h.file)).toBe(false);
    });
  }
});
