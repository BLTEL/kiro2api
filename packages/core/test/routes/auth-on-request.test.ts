/**
 * 鉴权挂在 `onRequest`:没带 / 带错 Key 的请求在读请求体之前就回 401。
 *
 * 挂在 `preHandler` 时,Fastify 先把请求体读完、解析完才轮到鉴权,所以未鉴权的客户端也能
 * 让网关接收并解析最大到上限的请求体,超限时回的还是 413 而不是 401。
 *
 * 装配镜像 index.ts:全局错误处理器 + 根 onRequest 建 ALS 上下文 + 根 onResponse 记那一行
 * 请求日志;四组路由(claude / openai 及其 /api 镜像、kiro、admin)各自注册。
 * `/api/*` 的 stripPluginUsage 标记仍挂在 preHandler,由 api-endpoint / openai endpoint 测试覆盖。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KiroProvider } from '../../src/kiro/provider.js';
import type { TokenSource } from '../../src/kiro/token-source.js';
import { HookBus } from '../../src/plugin-host/index.js';
import type { AccountPool } from '../../src/pool/account-pool.js';
import type { DeviceLoginManager } from '../../src/pool/device-login.js';
import type { EgressRegistry } from '../../src/pool/egress-registry.js';
import { registerAdminRoutes } from '../../src/routes/admin.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { gatewayErrorHandler } from '../../src/routes/error-handler.js';
import { registerKiroRoutes } from '../../src/routes/kiro.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';
import { getRequestContext, requestContextStorage } from '../../src/shared/request-context.js';

const API_KEY = 'sk-test-auth-on-request';
const ADMIN_KEY = 'admin-test-auth-on-request';
const MB = 1024 * 1024;
const OVERSIZED = JSON.stringify({ padding: 'a'.repeat(2 * MB) });

const MODEL_ROUTES = [
  '/claude/v1/messages',
  '/claude/v1/messages/count_tokens',
  '/api/claude/v1/messages',
  '/openai/v1/chat/completions',
  '/openai/v1/responses',
  '/api/openai/v1/chat/completions',
  '/api/openai/v1/responses',
] as const;

interface ResponseLogLine {
  hasContext: boolean;
  method: string;
  url: string;
  statusCode: number;
}

let responseLog: ResponseLogLine[] = [];

async function buildApp(): Promise<{ app: FastifyInstance; usage: ReturnType<typeof vi.fn> }> {
  // 实例级上限 1 MB(admin / kiro 用它),模型路由经 deps.bodyLimit 也是 1 MB。
  const app = Fastify({ logger: false, bodyLimit: 1 * MB });
  app.setErrorHandler(gatewayErrorHandler);
  app.addHook('onRequest', (_request, _reply, done) => {
    requestContextStorage.run({ reqId: 'test-req', startTime: Date.now() }, done);
  });
  // 镜像 index.ts 的 onResponse:401 也必须在这一行里出现,且能拿到请求上下文(reqId)。
  app.addHook('onResponse', (request, reply, done) => {
    responseLog.push({
      hasContext: getRequestContext() !== undefined,
      method: request.method,
      url: request.url,
      statusCode: reply.statusCode,
    });
    done();
  });

  const deps = {
    apiKey: API_KEY,
    kiroProvider: {} as KiroProvider,
    extractThinking: false,
    identityOverride: false,
    rejectUnsupportedDocuments: false,
    toolDescriptionMaxLen: 32_768,
    abortUpstreamOnDisconnect: false,
    emptyStreamRetries: 0,
    toolCallTextRescue: false,
    hookBus: new HookBus(),
    bodyLimit: 1 * MB,
  };
  const markStrip = (_req: unknown, _reply: unknown, done: () => void) => {
    const ctx = getRequestContext();
    if (ctx) ctx.stripPluginUsage = true;
    done();
  };
  await app.register(async (i) => registerClaudeRoutes(i, deps), { prefix: '/claude/v1' });
  await app.register(
    async (i) => {
      i.addHook('preHandler', markStrip);
      await registerClaudeRoutes(i, deps);
    },
    { prefix: '/api/claude/v1' },
  );
  await app.register(async (i) => registerOpenAiRoutes(i, deps), { prefix: '/openai/v1' });
  await app.register(
    async (i) => {
      i.addHook('preHandler', markStrip);
      await registerOpenAiRoutes(i, deps);
    },
    { prefix: '/api/openai/v1' },
  );

  const usage = vi.fn(async () => ({ usageBreakdownList: [] }));
  await app.register(
    async (i) =>
      registerKiroRoutes(i, {
        apiKey: API_KEY,
        tokenManager: { getUsageLimits: usage } as unknown as TokenSource,
      }),
    { prefix: '/kiro' },
  );
  await app.register(
    async (i) =>
      registerAdminRoutes(i, {
        adminKey: ADMIN_KEY,
        apiKey: API_KEY,
        pool: { list: () => [] } as unknown as AccountPool,
        logins: {} as DeviceLoginManager,
        egress: {} as EgressRegistry,
      }),
    { prefix: '/admin' },
  );
  await app.ready();
  return { app, usage };
}

function post(app: FastifyInstance, url: string, payload: string, key?: string) {
  return app.inject({
    method: 'POST',
    url,
    headers: {
      'content-type': 'application/json',
      ...(key !== undefined ? { 'x-api-key': key } : {}),
    },
    payload,
  });
}

describe('API key auth runs on onRequest, before the body is read', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
    responseLog = [];
  });

  for (const url of MODEL_ROUTES) {
    it(`${url}: no key + body over the limit → 401, not 413`, async () => {
      ({ app } = await buildApp());
      const res = await post(app, url, OVERSIZED);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({
        error: { type: 'authentication_error', message: 'Invalid API key' },
      });
    });
  }

  it('wrong key + body over the limit → 401', async () => {
    ({ app } = await buildApp());
    const res = await post(app, '/claude/v1/messages', OVERSIZED, 'wrong-key');
    expect(res.statusCode).toBe(401);
  });

  it('no key + invalid JSON → 401: the body is never parsed', async () => {
    ({ app } = await buildApp());
    const res = await post(app, '/openai/v1/chat/completions', '{"model":');
    expect(res.statusCode).toBe(401);
  });

  it('valid key + body over the limit is still 413', async () => {
    ({ app } = await buildApp());
    const res = await post(app, '/claude/v1/messages', OVERSIZED, API_KEY);
    expect(res.statusCode).toBe(413);
  });

  it('the 401 shows up in the onResponse request line, with the request context', async () => {
    ({ app } = await buildApp());
    await post(app, '/claude/v1/messages', OVERSIZED);
    expect(responseLog).toEqual([
      { hasContext: true, method: 'POST', url: '/claude/v1/messages', statusCode: 401 },
    ]);
  });

  it('CORS preflight without a key still gets 204 (cors runs before auth)', async () => {
    ({ app } = await buildApp());
    for (const url of ['/claude/v1/messages', '/api/openai/v1/chat/completions']) {
      const res = await app.inject({
        method: 'OPTIONS',
        url,
        headers: {
          origin: 'http://localhost:3000',
          'access-control-request-method': 'POST',
        },
      });
      expect(res.statusCode, url).toBe(204);
      expect(res.headers['access-control-allow-origin'], url).toBe('http://localhost:3000');
    }
  });

  it('/kiro/usage: no key → 401 without calling upstream; valid key → 200', async () => {
    let usage: ReturnType<typeof vi.fn>;
    ({ app, usage } = await buildApp());
    const denied = await app.inject({ method: 'GET', url: '/kiro/usage' });
    expect(denied.statusCode).toBe(401);
    expect(usage).not.toHaveBeenCalled();
    const ok = await app.inject({
      method: 'GET',
      url: '/kiro/usage',
      headers: { 'x-api-key': API_KEY },
    });
    expect(ok.statusCode).toBe(200);
  });

  it('/admin/api: no admin key + body over the limit → 401, not 413', async () => {
    ({ app } = await buildApp());
    const res = await post(app, '/admin/api/accounts/import', OVERSIZED);
    expect(res.statusCode).toBe(401);
    // 客户端 API key 不能当管理密钥用
    const wrong = await post(app, '/admin/api/accounts/import', OVERSIZED, API_KEY);
    expect(wrong.statusCode).toBe(401);
  });

  it('/admin/api: valid admin key passes auth; /admin page stays public', async () => {
    ({ app } = await buildApp());
    const status = await app.inject({
      method: 'GET',
      url: '/admin/api/connection',
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(status.statusCode).toBe(200);
    const page = await app.inject({ method: 'GET', url: '/admin' });
    expect(page.statusCode).toBe(200);
  });
});

describe('static guard: every API key hook is registered on onRequest', () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const ROUTES = path.resolve(__dirname, '../../src/routes');
  const FILES = ['claude.ts', 'openai.ts', 'kiro.ts', 'admin.ts'];

  for (const file of FILES) {
    it(`${file}: createApiKeyAuthHook is only used as an onRequest hook`, () => {
      const code = fs.readFileSync(path.join(ROUTES, file), 'utf-8');
      const uses = code.match(/addHook\(\s*'(\w+)'\s*,\s*createApiKeyAuthHook\(/g) ?? [];
      expect(uses.length, file).toBeGreaterThan(0);
      for (const use of uses) expect(use, file).toMatch(/addHook\(\s*'onRequest'/);
    });
  }
});
