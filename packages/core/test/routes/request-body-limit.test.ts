/**
 * `KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB` 从环境变量一路生效到模型路由。
 *
 * 镜像 index.ts 的装配:`loadConfigFromEnv()` → Fastify 实例级 `bodyLimit` 与路由 deps 的
 * `bodyLimit` 都取 `config.requestBodyLimitBytes`。模型路由自己也声明 bodyLimit(路由级覆盖实例级),
 * 所以只改实例级不够,这里两处一起验。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { loadConfigFromEnv } from '../../src/model/config.js';
import { HookBus } from '../../src/plugin-host/index.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';

const API_KEY = 'sk-test-body-limit';
const MB = 1024 * 1024;

const MODEL_ROUTES = [
  '/claude/v1/messages',
  '/claude/v1/messages/count_tokens',
  '/openai/v1/chat/completions',
  '/openai/v1/responses',
] as const;

/** 约 `bytes` 字节的 JSON 请求体;字段故意不合 schema,进到 handler 就回 400。 */
function bodyOfSize(bytes: number): string {
  return JSON.stringify({ padding: 'a'.repeat(bytes) });
}

async function buildApp(bodyLimit: number | undefined): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, ...(bodyLimit !== undefined ? { bodyLimit } : {}) });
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
    ...(bodyLimit !== undefined ? { bodyLimit } : {}),
  };
  await app.register(async (i) => registerClaudeRoutes(i, deps), { prefix: '/claude/v1' });
  await app.register(async (i) => registerOpenAiRoutes(i, deps), { prefix: '/openai/v1' });
  await app.ready();
  return app;
}

function post(app: FastifyInstance, url: string, payload: string) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
    payload,
  });
}

describe('request body limit', () => {
  let originalEnv: NodeJS.ProcessEnv;
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    originalEnv = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('KIRO2CLAUDE_')) delete process.env[key];
    }
    process.env.KIRO2CLAUDE_API_KEY = API_KEY;
  });

  afterEach(async () => {
    process.env = originalEnv;
    await app?.close();
    app = undefined;
  });

  it('KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB=1 rejects a 2 MB request on every model route', async () => {
    process.env.KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB = '1';
    const config = loadConfigFromEnv();
    expect(config.requestBodyLimitBytes).toBe(1 * MB);
    app = await buildApp(config.requestBodyLimitBytes);

    for (const url of MODEL_ROUTES) {
      const res = await post(app, url, bodyOfSize(2 * MB));
      expect(res.statusCode, url).toBe(413);
    }
  });

  it('unset: a 2 MB request still reaches the handler, as with the old hard-coded 50 MB', async () => {
    const config = loadConfigFromEnv();
    expect(config.requestBodyLimitBytes).toBe(50 * MB);
    app = await buildApp(config.requestBodyLimitBytes);

    for (const url of MODEL_ROUTES) {
      const res = await post(app, url, bodyOfSize(2 * MB));
      // 400 来自 handler 自己的 schema 校验:请求体没被上限拦住。
      expect(res.statusCode, url).toBe(400);
    }
  });

  it('routes keep the 50 MB default when deps carry no bodyLimit (instance default is 1 MB)', async () => {
    app = await buildApp(undefined);
    for (const url of MODEL_ROUTES) {
      const res = await post(app, url, bodyOfSize(2 * MB));
      expect(res.statusCode, url).toBe(400);
    }
  });
});
