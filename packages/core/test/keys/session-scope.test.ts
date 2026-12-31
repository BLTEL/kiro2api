/**
 * 会话键按客户端 Key 分域(`resolveConversationIdentity` 里的 `scopeSessionKey`)。
 *
 * - 系统 Key(`KIRO2CLAUDE_API_KEY`):上游会话身份和加多 Key 之前逐字节一致。下面的内联快照是在
 *   改动前的代码上生成的,覆盖 Claude(metadata / 请求头 / subagent)、OpenAI Chat、Responses
 *   (根线程 / 子线程)五种会话键来源。
 * - 非系统 Key:同一个会话键在不同 Key 下得到不同的 conversationId;同一个 Key 内照旧稳定,
 *   subagent 的 rootConversationId 仍指向同一个 Key 下的父会话。
 */

import type { AxiosResponse } from 'axios';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { HookBus } from '../../src/plugin-host/index.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';
import { requestContextStorage } from '../../src/shared/request-context.js';
import {
  buildClientKeysApp,
  type ClientKeysApp,
  SYSTEM_KEY as MULTI_KEY_SYSTEM_KEY,
} from '../helpers/client-keys-app.js';
import { buildAssistantResponseFrame, completedFrames } from '../helpers/event-stream.js';

const SYSTEM_KEY = 'sk-system-session-scope';
const SESSION_UUID = '0199a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b';

interface Identity {
  conversationId: string;
  rootConversationId: string;
  agentContinuationId: string;
  agentMode: string;
}

interface Call {
  url: string;
  headers?: Record<string, string>;
  payload: Record<string, unknown>;
}

const claudeBody = (extra: Record<string, unknown> = {}) => ({
  model: 'claude-opus-5',
  max_tokens: 64,
  messages: [{ role: 'user', content: 'hi' }],
  ...extra,
});

/** 五种会话键来源,各发一次。 */
const SCENARIOS: Record<string, Call> = {
  claudeMetadata: {
    url: '/claude/v1/messages',
    payload: claudeBody({ metadata: { user_id: `user_x_account__session_${SESSION_UUID}` } }),
  },
  claudeHeader: {
    url: '/claude/v1/messages',
    headers: { 'x-session-id': 'client-thread-1' },
    payload: claudeBody(),
  },
  claudeSubagent: {
    url: '/claude/v1/messages',
    headers: { 'x-claude-code-agent-id': 'agent-7' },
    payload: claudeBody({ metadata: { user_id: `user_x_account__session_${SESSION_UUID}` } }),
  },
  openaiChat: {
    url: '/openai/v1/chat/completions',
    payload: {
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'hi' }],
      prompt_cache_key: 'pck-chat',
    },
  },
  responsesRoot: {
    url: '/openai/v1/responses',
    headers: { 'thread-id': 'pck-codex' },
    payload: { model: 'gpt-5.6-sol', input: 'hi', prompt_cache_key: 'pck-codex' },
  },
  responsesSubagent: {
    url: '/openai/v1/responses',
    headers: { 'thread-id': 'thread-child-1' },
    payload: { model: 'gpt-5.6-sol', input: 'hi', prompt_cache_key: 'pck-codex' },
  },
};

let app: FastifyInstance | undefined;
let multi: ClientKeysApp | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  await multi?.close();
  multi = undefined;
});

function identityOf(body: string): Identity {
  const parsed = JSON.parse(body) as {
    conversationState: Omit<Identity, 'agentMode'>;
    agentMode: string;
  };
  const s = parsed.conversationState;
  return {
    conversationId: s.conversationId,
    rootConversationId: s.rootConversationId,
    agentContinuationId: s.agentContinuationId,
    agentMode: parsed.agentMode,
  };
}

/** Claude + OpenAI 路由,没有客户端 Key(单凭据模式);上游只记下请求体里的会话身份。 */
async function buildApp() {
  const seen: Identity[] = [];
  app = Fastify({ logger: false });
  app.addHook('onRequest', (_request, _reply, done) => {
    requestContextStorage.run({ reqId: 'scope', startTime: Date.now() }, done);
  });
  const provider = {
    callApi: async (body: string) => {
      seen.push(identityOf(body));
      return {
        data: Buffer.concat(completedFrames(buildAssistantResponseFrame('ok'))),
      } as AxiosResponse;
    },
  } as unknown as KiroProvider;
  const deps = {
    apiKey: SYSTEM_KEY,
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
  const send = async (call: Call): Promise<Identity> => {
    const before = seen.length;
    await app?.inject({
      method: 'POST',
      url: call.url,
      headers: { 'x-api-key': SYSTEM_KEY, ...call.headers },
      payload: call.payload,
    });
    expect(seen.length).toBe(before + 1);
    return seen[before] as Identity;
  };
  return send;
}

/** 多 Key 模式(真的鉴权钩子 + Key 存储);`send` 用给定的 Key 发一次。 */
async function buildMultiKeyApp() {
  multi = await buildClientKeysApp();
  const h = multi;
  const send = async (call: Call, key: string): Promise<Identity> => {
    const before = h.upstreamBodies.length;
    const res = await h.app.inject({
      method: 'POST',
      url: call.url,
      headers: { 'x-api-key': key, ...call.headers },
      payload: call.payload,
    });
    expect(res.statusCode, call.url).toBe(200);
    expect(h.upstreamBodies.length).toBe(before + 1);
    return identityOf(h.upstreamBodies[before] as string);
  };
  const newKey = (name: string): string => {
    const created = h.store?.create({ name });
    if (!created) throw new Error('no store');
    return created.plaintext;
  };
  return { send, newKey };
}

describe('system key: upstream conversation identity is unchanged', () => {
  it('matches the values computed before client keys existed', async () => {
    const send = await buildApp();
    const out: Record<string, Identity> = {};
    for (const [name, call] of Object.entries(SCENARIOS)) out[name] = await send(call);
    expect(out).toMatchInlineSnapshot(`
      {
        "claudeHeader": {
          "agentContinuationId": "20e1b42d-2782-4431-ba9c-8b4db195d5fa",
          "agentMode": "default-v2",
          "conversationId": "sess_a76ac494-fcc8-4737-a5ca-9d9b46dea587",
          "rootConversationId": "sess_a76ac494-fcc8-4737-a5ca-9d9b46dea587",
        },
        "claudeMetadata": {
          "agentContinuationId": "a37c36b6-c7d1-49b3-9509-fa766fd701de",
          "agentMode": "default-v2",
          "conversationId": "sess_528e850f-8929-4055-bad2-1736ca35aa8b",
          "rootConversationId": "sess_528e850f-8929-4055-bad2-1736ca35aa8b",
        },
        "claudeSubagent": {
          "agentContinuationId": "689d2e47-4b6a-4dd3-84d3-f0424f27501a",
          "agentMode": "general-task-execution",
          "conversationId": "9d65145a-2657-446f-b51b-9da57583db5e",
          "rootConversationId": "sess_528e850f-8929-4055-bad2-1736ca35aa8b",
        },
        "openaiChat": {
          "agentContinuationId": "840a0168-71f0-4d9f-8798-3d13daa7f1cb",
          "agentMode": "default-v2",
          "conversationId": "sess_ffefed54-7e5c-4482-9682-1c5d8f32a371",
          "rootConversationId": "sess_ffefed54-7e5c-4482-9682-1c5d8f32a371",
        },
        "responsesRoot": {
          "agentContinuationId": "7e1c1af9-1c1b-47a2-ad29-cc3ea982fc2e",
          "agentMode": "default-v2",
          "conversationId": "sess_2427ea73-1c7e-4664-bf5f-558c8fb52b1c",
          "rootConversationId": "sess_2427ea73-1c7e-4664-bf5f-558c8fb52b1c",
        },
        "responsesSubagent": {
          "agentContinuationId": "88a774a1-def8-4992-ad57-4ab092d9c2b3",
          "agentMode": "general-task-execution",
          "conversationId": "3ddde39f-6bf7-417b-a5c1-7bff6a74cf96",
          "rootConversationId": "sess_2427ea73-1c7e-4664-bf5f-558c8fb52b1c",
        },
      }
    `);
  });
});

describe('client keys: session keys are scoped per key', () => {
  it('the system key in multi-key mode keeps the identity of single-key mode', async () => {
    const single = await buildApp();
    const { send } = await buildMultiKeyApp();
    for (const [name, call] of Object.entries(SCENARIOS)) {
      const before = await single(call);
      const now = await send(call, MULTI_KEY_SYSTEM_KEY);
      expect(now, name).toEqual(before);
    }
  });

  it('two keys with the same session key get different conversations, each stable within its key', async () => {
    const { send, newKey } = await buildMultiKeyApp();
    const a = newKey('a');
    const b = newKey('b');
    for (const [name, call] of Object.entries(SCENARIOS)) {
      const a1 = await send(call, a);
      const a2 = await send(call, a);
      const b1 = await send(call, b);
      const sys = await send(call, MULTI_KEY_SYSTEM_KEY);
      expect(a2, name).toEqual(a1);
      for (const field of [
        'conversationId',
        'rootConversationId',
        'agentContinuationId',
      ] as const) {
        expect(b1[field], `${name} ${field}`).not.toBe(a1[field]);
        expect(sys[field], `${name} ${field}`).not.toBe(a1[field]);
        expect(sys[field], `${name} ${field}`).not.toBe(b1[field]);
      }
      // 会话形态不变:主会话 sess_ 前缀、subagent 裸 UUID 与子 agent 模式
      expect(a1.agentMode, name).toBe(sys.agentMode);
      expect(a1.conversationId.startsWith('sess_'), name).toBe(
        sys.conversationId.startsWith('sess_'),
      );
    }
  });

  it("a subagent's root is its parent conversation under the same key", async () => {
    const { send, newKey } = await buildMultiKeyApp();
    const a = newKey('a');
    const claudeMain = await send(SCENARIOS.claudeMetadata as Call, a);
    const claudeSub = await send(SCENARIOS.claudeSubagent as Call, a);
    expect(claudeSub.rootConversationId).toBe(claudeMain.conversationId);
    expect(claudeSub.conversationId).not.toBe(claudeMain.conversationId);
    const codexRoot = await send(SCENARIOS.responsesRoot as Call, a);
    const codexSub = await send(SCENARIOS.responsesSubagent as Call, a);
    expect(codexSub.rootConversationId).toBe(codexRoot.conversationId);
  });

  it('without a session key every request still gets a random conversation', async () => {
    const { send, newKey } = await buildMultiKeyApp();
    const a = newKey('a');
    const call: Call = { url: '/claude/v1/messages', payload: claudeBody() };
    const one = await send(call, a);
    const two = await send(call, a);
    expect(two.conversationId).not.toBe(one.conversationId);
  });
});
