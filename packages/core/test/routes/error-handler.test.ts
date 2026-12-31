/**
 * 全局错误处理器(`routes/error-handler.ts`,index.ts `app.setErrorHandler`)。
 *
 * 路由里没被接住的异常、请求体解析失败、请求体超限都落到这里。钉死的是:
 *   - 按路由前缀出协议错误体:`/openai/v1`、`/api/openai/v1` 出 OpenAI 体,其它出 Claude 体;
 *   - Fastify 自己的错误:413 → `request_too_large`,其它 4xx → 400 `invalid_request_error`;
 *     其余(含带上游 `.status` 的内部异常)→ 500;
 *   - 响应体里绝不出现 `err.message`(leak detection),也不是 Fastify 默认的
 *     `{statusCode, code, error, message}`;
 *   - 客户端造成的 4xx 记 warn 不记 error;真实故障(500)仍记 error(反向守卫)。
 *
 * 装配镜像 index.ts:先 setErrorHandler 再注册各前缀作用域(路由在定义时记下当时的处理器)。
 * 「路由里抛错」用真实路由:mock 掉 `convertRequest`,三个模型 handler 都会把非
 * ConversionError 原样抛出。
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { KiroHttpError } from '../../src/kiro/token-manager.js';
import { HookBus } from '../../src/plugin-host/index.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { gatewayErrorHandler } from '../../src/routes/error-handler.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';
import { logger } from '../../src/shared/logger.js';
import { getRequestContext, requestContextStorage } from '../../src/shared/request-context.js';

const SENSITIVE = vi.hoisted(
  () => 'LEAK-SENTINEL RefreshTokenInvalidError profileArn=arn:aws:codewhisperer:REDACTED',
);
const state = vi.hoisted(() => ({
  throwInConvert: false,
  /** 抛哪个异常;未设 = 带敏感 message 的普通 Error。 */
  error: undefined as Error | undefined,
}));

vi.mock('../../src/claude/converter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/claude/converter.js')>();
  return {
    ...actual,
    convertRequest: (...args: Parameters<typeof actual.convertRequest>) => {
      if (state.throwInConvert) throw state.error ?? new Error(SENSITIVE);
      return actual.convertRequest(...args);
    },
  };
});

const API_KEY = 'sk-test-error-handler';
const MB = 1024 * 1024;
const INTERNAL = 'Service encountered an internal error.';
const SSE_PREFIX = 'event: ping\ndata: {}\n\n';

const CLAUDE_BODY = {
  model: 'claude-sonnet-4-6',
  max_tokens: 64,
  messages: [{ role: 'user', content: 'hi' }],
};
const CHAT_BODY = { model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }] };
const RESPONSES_BODY = { model: 'gpt-5.6-sol', input: 'hi' };

const CLAUDE_ROUTES = [
  { url: '/claude/v1/messages', body: CLAUDE_BODY },
  { url: '/api/claude/v1/messages', body: CLAUDE_BODY },
];
const OPENAI_ROUTES = [
  { url: '/openai/v1/chat/completions', body: CHAT_BODY },
  { url: '/api/openai/v1/chat/completions', body: CHAT_BODY },
  { url: '/openai/v1/responses', body: RESPONSES_BODY },
  { url: '/api/openai/v1/responses', body: RESPONSES_BODY },
];

type LogEntry = { level: string; obj: Record<string, unknown> };
let logs: LogEntry[] = [];

function recordLogs(): void {
  logs = [];
  const rec = (level: string) => (obj: unknown) => {
    logs.push({
      level,
      obj:
        typeof obj === 'object' && obj !== null ? (obj as Record<string, unknown>) : { msg: obj },
    });
  };
  const fake = {
    trace: rec('trace'),
    debug: rec('debug'),
    info: rec('info'),
    warn: rec('warn'),
    error: rec('error'),
    fatal: rec('fatal'),
  };
  // 请求上下文里 getLogger() = logger.child({reqId}),换掉 child 就能看到每条日志的级别。
  vi.spyOn(logger, 'child').mockReturnValue(fake as unknown as ReturnType<typeof logger.child>);
}

const levels = (level: string) => logs.filter((l) => l.level === level);

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.setErrorHandler(gatewayErrorHandler);
  app.addHook('onRequest', (_request, _reply, done) => {
    requestContextStorage.run({ reqId: 'test-req', startTime: Date.now() }, done);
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
  // 「其它路径」:插件 / kiro / admin 这类不在两个协议前缀下的路由。
  app.get('/plugin/boom', async () => {
    throw new Error(SENSITIVE);
  });
  // 响应头已经写出(SSE 已开始)之后才抛:不能再往流里追加 JSON 错误体。
  app.get('/openai/v1/boom-after-headers', async (_request, reply) => {
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    reply.raw.write(SSE_PREFIX);
    throw new Error(SENSITIVE);
  });
  // 请求体已读完(或本来就没有)之后客户端断开,handler 随后遇到真实故障。
  app.route({
    method: ['GET', 'POST'],
    url: '/plugin/fail-after-disconnect',
    handler: async (request) => {
      const socket = request.raw.socket;
      if (!socket.destroyed) await new Promise((r) => socket.once('close', r));
      throw new KiroHttpError(500, SENSITIVE, SENSITIVE);
    },
  });
  // 插件挂在根实例上的 hook 在读请求体之前就抛错:此时 HTTP 报文还没收完(complete=false),
  // 但客户端一直连着,这是真实故障。
  app.addHook('onRequest', async (request) => {
    if (request.url === '/plugin/hook-fails-before-body') throw new Error(SENSITIVE);
  });
  app.post('/plugin/hook-fails-before-body', async () => ({ ok: true }));
  await app.ready();
  return app;
}

function post(app: FastifyInstance, url: string, payload: unknown) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

function expectNoLeak(payload: string): void {
  expect(payload).not.toContain('LEAK-SENTINEL');
  expect(payload).not.toMatch(/RefreshToken|profileArn|codewhisperer|kiro|aws|upstream/i);
  // 不是 Fastify 默认错误体
  expect(payload).not.toMatch(/"statusCode"|FST_ERR|Internal Server Error/);
}

describe('global error handler', () => {
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    state.throwInConvert = false;
    state.error = undefined;
    recordLogs();
  });

  afterEach(async () => {
    state.throwInConvert = false;
    state.error = undefined;
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  describe('a plain Error thrown inside a route → 500, no message on the wire', () => {
    for (const { url, body } of CLAUDE_ROUTES) {
      it(`${url}: Claude error body`, async () => {
        app = await buildApp();
        state.throwInConvert = true;
        const res = await post(app, url, body);
        expect(res.statusCode).toBe(500);
        expectNoLeak(res.payload);
        expect(res.json()).toEqual({ error: { type: 'api_error', message: INTERNAL } });
        // 反向守卫:真实故障仍记 error,原始异常留在日志里供排障。
        const errors = levels('error');
        expect(errors).toHaveLength(1);
        expect((errors[0].obj.err as Error).message).toBe(SENSITIVE);
      });
    }

    for (const { url, body } of OPENAI_ROUTES) {
      it(`${url}: OpenAI error body`, async () => {
        app = await buildApp();
        state.throwInConvert = true;
        const res = await post(app, url, body);
        expect(res.statusCode).toBe(500);
        expectNoLeak(res.payload);
        expect(res.json()).toEqual({
          error: { message: INTERNAL, type: 'api_error', param: null, code: null },
        });
        expect(levels('error')).toHaveLength(1);
      });
    }

    it('other paths: Claude error body', async () => {
      app = await buildApp();
      const res = await app.inject({ method: 'GET', url: '/plugin/boom' });
      expect(res.statusCode).toBe(500);
      expectNoLeak(res.payload);
      expect(res.json()).toEqual({ error: { type: 'api_error', message: INTERNAL } });
      expect(levels('error')).toHaveLength(1);
    });

    it('after the response headers are out: ends the stream without appending a body', async () => {
      app = await buildApp();
      const res = await app.inject({ method: 'GET', url: '/openai/v1/boom-after-headers' });
      expect(res.statusCode).toBe(200);
      expect(res.payload).toBe(SSE_PREFIX);
      expect(levels('error')).toHaveLength(1);
    });
  });

  describe('body that is not valid JSON → 400 invalid_request_error, logged as warn', () => {
    for (const { url } of CLAUDE_ROUTES) {
      it(`${url}: Claude error body`, async () => {
        app = await buildApp();
        const res = await post(app, url, '{"model":');
        expect(res.statusCode).toBe(400);
        expectNoLeak(res.payload);
        expect(res.json()).toEqual({
          error: { type: 'invalid_request_error', message: 'Request body is not valid JSON.' },
        });
        expect(levels('error')).toHaveLength(0);
        expect(levels('warn').length).toBeGreaterThan(0);
      });
    }

    for (const { url } of OPENAI_ROUTES) {
      it(`${url}: OpenAI error body`, async () => {
        app = await buildApp();
        const res = await post(app, url, '{"model":');
        expect(res.statusCode).toBe(400);
        expectNoLeak(res.payload);
        expect(res.json()).toEqual({
          error: {
            message: 'Request body is not valid JSON.',
            type: 'invalid_request_error',
            param: null,
            code: null,
          },
        });
        expect(levels('error')).toHaveLength(0);
        expect(levels('warn').length).toBeGreaterThan(0);
      });
    }
  });

  describe('authenticated request over the body limit → 413 request_too_large', () => {
    const big = JSON.stringify({ padding: 'a'.repeat(2 * MB) });

    for (const { url } of CLAUDE_ROUTES) {
      it(`${url}: Claude error body`, async () => {
        app = await buildApp();
        const res = await post(app, url, big);
        expect(res.statusCode).toBe(413);
        expectNoLeak(res.payload);
        const body = res.json() as { error: Record<string, unknown> };
        expect(Object.keys(body.error).sort()).toEqual(['message', 'type']);
        expect(body.error.type).toBe('request_too_large');
        expect(levels('error')).toHaveLength(0);
        expect(levels('warn').length).toBeGreaterThan(0);
      });
    }

    for (const { url } of OPENAI_ROUTES) {
      it(`${url}: OpenAI error body`, async () => {
        app = await buildApp();
        const res = await post(app, url, big);
        expect(res.statusCode).toBe(413);
        expectNoLeak(res.payload);
        const body = res.json() as { error: Record<string, unknown> };
        expect(Object.keys(body.error).sort()).toEqual(['code', 'message', 'param', 'type']);
        expect(body.error.type).toBe('request_too_large');
        expect(levels('error')).toHaveLength(0);
        expect(levels('warn').length).toBeGreaterThan(0);
      });
    }
  });
});

describe('global error handler: an internal error that carries an HTTP status', () => {
  // KiroHttpError / axios 错误自带 `.status`(上游的状态码)。没被调用点接住、落到这里时,
  // 只有 Fastify 自己的错误(FST_ERR_*)才按它的状态码分 413 / 400;别的状态码不能当成
  // 客户端错误,否则上游 401/403 会变成 400 invalid_request_error,还只记 warn。
  const upstream403 = () => {
    const e = new Error(SENSITIVE) as Error & { status: number };
    e.status = 403;
    return e;
  };
  const CASES = [
    { name: 'plain Error with status 403', make: upstream403 },
    { name: 'KiroHttpError(403)', make: () => new KiroHttpError(403, SENSITIVE, SENSITIVE) },
  ];
  const ROUTES = [
    { url: '/claude/v1/messages', body: CLAUDE_BODY, openai: false },
    { url: '/openai/v1/chat/completions', body: CHAT_BODY, openai: true },
    { url: '/api/openai/v1/responses', body: RESPONSES_BODY, openai: true },
  ];
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    state.throwInConvert = true;
    recordLogs();
  });

  afterEach(async () => {
    state.throwInConvert = false;
    state.error = undefined;
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  for (const c of CASES) {
    for (const r of ROUTES) {
      it(`${c.name} on ${r.url}: 500 api_error, neutral body, logged as error`, async () => {
        state.error = c.make();
        app = await buildApp();
        const res = await post(app, r.url, r.body);
        expect(res.statusCode).not.toBe(400);
        expect(res.statusCode).toBe(500);
        expectNoLeak(res.payload);
        expect(res.json()).toEqual(
          r.openai
            ? { error: { message: INTERNAL, type: 'api_error', param: null, code: null } }
            : { error: { type: 'api_error', message: INTERNAL } },
        );
        expect(levels('error')).toHaveLength(1);
        expect(levels('warn')).toHaveLength(0);
      });
    }
  }
});

describe('global error handler: the client disconnects', () => {
  // 请求体传到一半时断开:Fastify 读请求体拿到请求流的 ECONNRESET('aborted'),补上
  // statusCode 400 但没有 FST_ERR_ 码。这是客户端造成的,记 warn。
  // 请求体已经读完(或本来就没有请求体)之后才断开:之后 handler 抛的是真实故障,记 error。
  let app: FastifyInstance | undefined;

  beforeEach(() => recordLogs());
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  /** 发出 `raw`,等 `holdMs` 让服务端读完能读的部分,再断开;等到服务端记下日志为止。 */
  async function sendThenDisconnect(raw: string, holdMs = 50): Promise<void> {
    app = await buildApp();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as net.AddressInfo;
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(raw);
        setTimeout(() => socket.destroy(), holdMs);
      });
      socket.on('error', reject);
      socket.on('close', () => resolve());
    });
    for (let i = 0; i < 50 && logs.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const request = (method: string, url: string, extra: string, body = '') =>
    `${method} ${url} HTTP/1.1\r\nHost: localhost\r\nx-api-key: ${API_KEY}\r\n${extra}\r\n${body}`;

  it('mid-body: logs warn, not error', async () => {
    await sendThenDisconnect(
      request(
        'POST',
        '/claude/v1/messages',
        'content-type: application/json\r\ncontent-length: 1000\r\n',
        '{"model":',
      ),
    );
    expect(levels('error')).toHaveLength(0);
    expect(levels('warn').map((l) => l.obj.error_code)).toEqual(['ECONNRESET']);
  });

  for (const [name, raw] of [
    ['GET, no body', request('GET', '/plugin/fail-after-disconnect', '')],
    [
      'POST with content-length: 0',
      request('POST', '/plugin/fail-after-disconnect', 'content-length: 0\r\n'),
    ],
    [
      'POST whose body was fully read',
      request(
        'POST',
        '/plugin/fail-after-disconnect',
        'content-type: application/json\r\ncontent-length: 2\r\n',
        '{}',
      ),
    ],
  ] as const) {
    it(`${name}, then the handler fails: a real failure, logged as error`, async () => {
      await sendThenDisconnect(raw);
      expect(levels('warn')).toHaveLength(0);
      const errors = levels('error');
      expect(errors).toHaveLength(1);
      expect(errors[0].obj.err).toBeInstanceOf(KiroHttpError);
    });
  }
});

describe('global error handler: a hook fails before the body is read, client still connected', () => {
  let app: FastifyInstance | undefined;

  beforeEach(() => recordLogs());
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  for (const [name, size] of [
    ['10-byte body', 10],
    ['2 MB body', 2 * MB],
  ] as const) {
    it(`${name}: 500 api_error, logged as error`, async () => {
      app = await buildApp();
      await app.listen({ host: '127.0.0.1', port: 0 });
      const { port } = app.server.address() as net.AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/plugin/hook-fails-before-body`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ p: 'a'.repeat(Math.max(0, size - 8)) }),
      });
      const payload = await res.text();
      expect(res.status).toBe(500);
      expectNoLeak(payload);
      expect(JSON.parse(payload)).toEqual({ error: { type: 'api_error', message: INTERNAL } });
      expect(levels('warn')).toHaveLength(0);
      expect(levels('error')).toHaveLength(1);
    });
  }
});

describe('static guard: index.ts installs the handler before any route scope', () => {
  // 每条路由在定义时记下当时的错误处理器;在 register 之后才 setErrorHandler,
  // 已定义的路由仍用 Fastify 默认处理器(回 err.message)。
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const code = fs
    .readFileSync(path.resolve(__dirname, '../../src/index.ts'), 'utf-8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  it('setErrorHandler(gatewayErrorHandler) comes before the first app.register', () => {
    const handlerAt = code.indexOf('app.setErrorHandler(gatewayErrorHandler)');
    const firstRegister = code.indexOf('app.register(');
    expect(handlerAt).toBeGreaterThan(-1);
    expect(firstRegister).toBeGreaterThan(-1);
    expect(handlerAt).toBeLessThan(firstRegister);
  });
});
