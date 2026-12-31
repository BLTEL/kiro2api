/**
 * 序列化失败的 leak-detection:三个模型端点(Claude Messages、OpenAI Chat、OpenAI Responses)
 * 在 `serializeKiroRequest` 抛错时回 500,响应体只能是中性文案,异常文本只进日志。
 *
 * 注入方式:整份文件 mock 掉 `serializeKiroRequest`,让它抛一个带敏感片段的 Error。
 * 正常请求里它不会失败(JSON.stringify 只在循环引用 / BigInt 时抛),所以只能在测试里造。
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { HookBus } from '../../src/plugin-host/index.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';
import { requestContextStorage } from '../../src/shared/request-context.js';

const SENTINEL = vi.hoisted(() => 'LEAK-SENTINEL profileArn=REDACTED kiro upstream internals');

vi.mock('../../src/kiro/model/requests/kiro.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/kiro/model/requests/kiro.js')>();
  return {
    ...actual,
    serializeKiroRequest: () => {
      throw new Error(SENTINEL);
    },
  };
});

const API_KEY = 'test-key';

function makeProvider(): KiroProvider {
  const fail = async () => {
    throw new Error('provider must not be called when serialization fails');
  };
  return {
    callApi: vi.fn(fail),
    callApiStream: vi.fn(fail),
    callMcp: vi.fn(fail),
  } as unknown as KiroProvider;
}

async function buildApp(provider: KiroProvider): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', (request, _reply, done) => {
    const reqId = (request.headers['x-request-id'] as string) || 'test-req';
    requestContextStorage.run({ reqId, startTime: Date.now() }, done);
  });
  const deps = {
    apiKey: API_KEY,
    kiroProvider: provider,
    extractThinking: false,
    identityOverride: false,
    rejectUnsupportedDocuments: false,
    toolDescriptionMaxLen: 32_768,
    abortUpstreamOnDisconnect: false,
    emptyStreamRetries: 0,
    toolCallTextRescue: false,
    hookBus: new HookBus(),
  };
  await app.register(async (i) => registerClaudeRoutes(i, deps), { prefix: '/claude/v1' });
  await app.register(async (i) => registerOpenAiRoutes(i, deps), { prefix: '/openai/v1' });
  await app.ready();
  return app;
}

const CASES = [
  {
    name: 'Claude /messages',
    url: '/claude/v1/messages',
    payload: {
      model: 'claude-sonnet-4-6',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    },
  },
  {
    name: 'OpenAI /chat/completions',
    url: '/openai/v1/chat/completions',
    payload: { model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }] },
  },
  {
    name: 'OpenAI /responses',
    url: '/openai/v1/responses',
    payload: { model: 'gpt-5.6-sol', input: 'hi' },
  },
] as const;

describe('serialization failure does not leak the exception into the response body', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  for (const c of CASES) {
    it(`${c.name}: 500 with a neutral message`, async () => {
      const provider = makeProvider();
      app = await buildApp(provider);
      const res = await app.inject({
        method: 'POST',
        url: c.url,
        headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
        payload: c.payload,
      });

      expect(res.statusCode).toBe(500);
      // leak detection:异常文本、上游身份、内部步骤名都不能上 wire。
      expect(res.payload).not.toContain(SENTINEL);
      expect(res.payload).not.toContain('LEAK-SENTINEL');
      expect(res.payload).not.toMatch(/kiro|aws|upstream|profileArn|serializ/i);
      const body = res.json() as { error: { type: string; message: string } };
      expect(body.error.message).toBe('Service encountered an internal error.');
      expect(provider.callApi).not.toHaveBeenCalled();
      expect(provider.callApiStream).not.toHaveBeenCalled();
    });
  }
});
