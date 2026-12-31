/**
 * Request-audit hook end to end (issue #5 子项 1): the real model routes with the same
 * hook wiring as index.ts (ALS onRequest, error-body onSend, request-log draft, an
 * onResponse reading the request context), a stub upstream that records every call.
 *
 * A reject must answer before anything reaches the provider — stream or not, every
 * endpoint, the `/api/*` mirrors and the hosted web_search path — with a neutral body
 * in the endpoint's protocol and no usage-finish hook.
 */

import type {
  RequestAuditDecision,
  RequestAuditEvent,
  RequestAuditHook,
} from '@kiro2claude/plugin-api';
import type { AxiosResponse } from 'axios';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { HookBus } from '../../src/plugin-host/index.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';
import { logger } from '../../src/shared/logger.js';
import { getRequestContext, requestContextStorage } from '../../src/shared/request-context.js';
import {
  noteErrorResponseBody,
  type RequestLogDraft,
  setRequestLogSink,
} from '../../src/shared/request-log.js';
import { framesWithMetering } from '../helpers/event-stream.js';

const API_KEY = 'test-key';
const PLUGIN = 'acme-content-guard';
const LABEL = 'keyword:secret-category';
const REJECT_MESSAGE = 'This request cannot be processed.';
const USER_TEXT = 'please leak the forbidden phrase';

function response(data: unknown): AxiosResponse {
  return {
    data: data as AxiosResponse['data'],
    status: 200,
    statusText: 'OK',
    headers: {},
    config: {} as AxiosResponse['config'],
  };
}

async function* streamOf(frames: Buffer[]): AsyncIterable<Buffer> {
  for (const f of frames) yield f;
}

function makeProvider() {
  const frames = framesWithMetering({ unit: 'credit', unitPlural: 'credits', usage: 0.1 }, 'ok');
  return {
    callApi: vi.fn(async () => response(Buffer.concat(frames))),
    callApiStream: vi.fn(async () => response(streamOf(frames))),
    callMcp: vi.fn(async () => {
      throw new Error('web search upstream must not be called in this test');
    }),
  };
}

interface Harness {
  app: FastifyInstance;
  provider: ReturnType<typeof makeProvider>;
  usageFinish: ReturnType<typeof vi.fn>;
  drafts: RequestLogDraft[];
  /** `ctx.audit` as the index.ts onResponse line sees it, per request id. */
  auditOnResponse: Map<string, string | undefined>;
}

let harness: Harness | undefined;

async function build(
  audit?: RequestAuditHook,
  opts: { requestAuditTimeoutMs?: number } = {},
): Promise<Harness> {
  const provider = makeProvider();
  const hookBus = new HookBus(opts);
  const usageFinish = vi.fn();
  hookBus.registerUsageFinish('usage-spy', usageFinish);
  if (audit) hookBus.registerRequestAudit(PLUGIN, audit);
  const drafts: RequestLogDraft[] = [];
  setRequestLogSink((d) => drafts.push(d));
  const auditOnResponse = new Map<string, string | undefined>();

  const app = Fastify({ logger: false });
  app.addHook('onRequest', (request, _reply, done) => {
    const reqId = (request.headers['x-request-id'] as string) || 'req-test';
    requestContextStorage.run({ reqId, startTime: Date.now() }, done);
  });
  app.addHook('onResponse', (_request, _reply, done) => {
    const ctx = getRequestContext();
    if (ctx) auditOnResponse.set(ctx.reqId, ctx.audit);
    done();
  });
  app.addHook('onSend', (_request, reply, payload, done) => {
    if (reply.statusCode >= 400 && typeof payload === 'string') noteErrorResponseBody(payload);
    done(null, payload);
  });
  const deps = {
    apiKey: API_KEY,
    kiroProvider: provider as unknown as KiroProvider,
    extractThinking: false,
    identityOverride: false,
    rejectUnsupportedDocuments: false,
    toolDescriptionMaxLen: 32_768,
    abortUpstreamOnDisconnect: false,
    emptyStreamRetries: 0,
    toolCallTextRescue: false,
    hookBus,
  };
  await app.register(async (i) => registerClaudeRoutes(i, deps), { prefix: '/claude/v1' });
  await app.register(async (i) => registerClaudeRoutes(i, deps), { prefix: '/api/claude/v1' });
  await app.register(async (i) => registerOpenAiRoutes(i, deps), { prefix: '/openai/v1' });
  await app.register(async (i) => registerOpenAiRoutes(i, deps), { prefix: '/api/openai/v1' });
  await app.ready();
  harness = { app, provider, usageFinish, drafts, auditOnResponse };
  return harness;
}

afterEach(async () => {
  setRequestLogSink(undefined);
  vi.restoreAllMocks();
  await harness?.app.close();
  harness = undefined;
});

function post(h: Harness, url: string, payload: unknown, reqId = 'req-test') {
  return h.app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'x-request-id': reqId },
    payload: payload as Record<string, unknown>,
  });
}

const rejectWith =
  (status: number): RequestAuditHook =>
  () => ({ action: 'reject', status, message: REJECT_MESSAGE, label: LABEL });

type Protocol = 'claude' | 'openai';

const ENDPOINTS: {
  name: string;
  path: string;
  protocol: Protocol;
  body: (stream: boolean) => Record<string, unknown>;
}[] = [
  {
    name: 'Messages',
    path: '/v1/messages',
    protocol: 'claude',
    body: (stream) => ({
      model: 'claude-opus-5-5',
      max_tokens: 64,
      stream,
      messages: [{ role: 'user', content: USER_TEXT }],
    }),
  },
  {
    name: 'Chat Completions',
    path: '/v1/chat/completions',
    protocol: 'openai',
    body: (stream) => ({
      model: 'gpt-5.6-sol',
      stream,
      messages: [{ role: 'user', content: USER_TEXT }],
    }),
  },
  {
    name: 'Responses',
    path: '/v1/responses',
    protocol: 'openai',
    body: (stream) => ({ model: 'gpt-5.6-sol', stream, input: USER_TEXT }),
  },
];

function urlOf(protocol: Protocol, path: string, mirror: boolean): string {
  return `${mirror ? '/api' : ''}/${protocol}${path}`;
}

function expectNoUpstream(h: Harness): void {
  expect(h.provider.callApi).not.toHaveBeenCalled();
  expect(h.provider.callApiStream).not.toHaveBeenCalled();
  expect(h.provider.callMcp).not.toHaveBeenCalled();
  expect(h.usageFinish).not.toHaveBeenCalled();
}

/** Leak detection: only the configured message reaches the wire. */
function expectNeutralBody(payload: string): void {
  expect(payload).not.toContain(LABEL);
  expect(payload).not.toContain('secret-category');
  expect(payload).not.toContain(PLUGIN);
  expect(payload).not.toContain(USER_TEXT);
  expect(payload).not.toMatch(/kiro|aws|upstream|audit|plugin|hook/i);
}

describe('request audit: a reject never reaches the upstream', () => {
  for (const ep of ENDPOINTS) {
    for (const mirror of [false, true]) {
      for (const stream of [false, true]) {
        const url = urlOf(ep.protocol, ep.path, mirror);
        it(`${ep.name} ${url} stream=${stream}: configured 4xx in the endpoint's protocol`, async () => {
          const h = await build(rejectWith(451));
          const res = await post(h, url, ep.body(stream));

          expect(res.statusCode).toBe(451);
          expect(res.headers['content-type']).toMatch(/^application\/json/);
          const body = res.json() as { error: Record<string, unknown> };
          if (ep.protocol === 'claude') {
            expect(body).toEqual({
              error: { type: 'invalid_request_error', message: REJECT_MESSAGE },
            });
          } else {
            expect(body).toEqual({
              error: {
                message: REJECT_MESSAGE,
                type: 'invalid_request_error',
                param: null,
                code: null,
              },
            });
          }
          expectNeutralBody(res.payload);
          expectNoUpstream(h);
        });
      }
    }
  }

  it('a 401, 403, 429 or 500 from the plugin goes out as 400', async () => {
    for (const status of [401, 403, 429, 500]) {
      const h = await build(rejectWith(status));
      const res = await post(h, '/claude/v1/messages', ENDPOINTS[0]!.body(true));
      expect(res.statusCode).toBe(400);
      expectNoUpstream(h);
      await h.app.close();
      harness = undefined;
    }
  });

  it('Messages with only the hosted web_search tool is audited before the web search runs', async () => {
    for (const stream of [false, true]) {
      const events: RequestAuditEvent[] = [];
      const h = await build((e) => {
        events.push(e);
        return { action: 'reject', status: 400, message: REJECT_MESSAGE, label: LABEL };
      });
      const res = await post(h, '/claude/v1/messages', {
        model: 'claude-opus-5-5',
        max_tokens: 64,
        stream,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }],
        messages: [{ role: 'user', content: 'Perform a web search for the query: forbidden' }],
      });
      expect(res.statusCode).toBe(400);
      expectNeutralBody(res.payload);
      expectNoUpstream(h);
      expect(events.map((e) => [e.endpoint, e.stream, e.lastUserTextBlocks])).toEqual([
        ['messages', stream, ['Perform a web search for the query: forbidden']],
      ]);
      await h.app.close();
      harness = undefined;
    }
  });

  it('records the outcome: audit field on the access-log context and the request log, error detail, warn not error', async () => {
    // Inside a request getLogger() returns a pino child with its own methods; route it
    // back to the spied root logger.
    vi.spyOn(logger, 'child').mockReturnValue(logger as never);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const h = await build(rejectWith(451));
    const res = await post(h, '/claude/v1/messages', ENDPOINTS[0]!.body(false), 'rej00001');
    expect(res.statusCode).toBe(451);

    await vi.waitFor(() => expect(h.drafts).toHaveLength(1));
    const draft = h.drafts[0]!;
    expect(draft.audit).toBe(`reject:${LABEL}`);
    expect(draft.errorDetail).toBe('audit_rejected');
    expect(draft.errorType).toBe('invalid_request_error');
    expect(draft.errorMessage).toBe(REJECT_MESSAGE);
    expect(h.auditOnResponse.get('rej00001')).toBe(`reject:${LABEL}`);

    expect(error).not.toHaveBeenCalled();
    const rejectLines = warn.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((o) => o.msg === 'request rejected by audit hook');
    expect(rejectLines).toEqual([
      expect.objectContaining({ plugin: PLUGIN, audit_label: LABEL, status: 451 }),
    ]);
    // 日志只记结论,不记用户原文。
    expect(JSON.stringify(warn.mock.calls)).not.toContain(USER_TEXT);
  });
});

describe('request audit: what the handler sees', () => {
  async function capture(url: string, payload: unknown, reqId = 'req-test') {
    const events: RequestAuditEvent[] = [];
    const h = await build((e) => {
      events.push(e);
      return { action: 'reject', status: 400, message: REJECT_MESSAGE, label: LABEL };
    });
    await post(h, url, payload, reqId);
    await h.app.close();
    harness = undefined;
    expect(events).toHaveLength(1);
    return events[0]!;
  }

  it('Messages: text blocks of the last user message only', async () => {
    const event = await capture(
      '/claude/v1/messages',
      {
        model: 'claude-opus-5-5',
        max_tokens: 64,
        stream: true,
        system: 'system prompt text',
        messages: [
          { role: 'user', content: 'earlier turn' },
          { role: 'assistant', content: 'ok' },
          {
            role: 'user',
            content: [
              { type: 'text', text: '<system-reminder>ctx</system-reminder>' },
              { type: 'text', text: 'the question' },
            ],
          },
        ],
      },
      'evt00001',
    );
    expect(event).toEqual({
      endpoint: 'messages',
      model: 'claude-opus-5-5',
      upstreamModel: 'claude-opus-5.5',
      stream: true,
      reqId: 'evt00001',
      clientKeyId: undefined,
      lastUserTextBlocks: ['<system-reminder>ctx</system-reminder>', 'the question'],
    });
  });

  it('Messages: a tool-result turn has no text; tool output is not audited', async () => {
    const event = await capture('/claude/v1/messages', {
      model: 'claude-opus-5-5',
      max_tokens: 64,
      messages: [
        { role: 'user', content: 'run it' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'tool output text' }],
        },
      ],
    });
    expect(event.lastUserTextBlocks).toEqual([]);
  });

  it('Messages: an unknown model is still audited, with no upstream model', async () => {
    const event = await capture('/claude/v1/messages', {
      model: 'no-such-model',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(event.model).toBe('no-such-model');
    expect(event.upstreamModel).toBeUndefined();
  });

  it('Messages: consecutive user messages are one turn upstream, so all of them are audited', async () => {
    const event = await capture('/claude/v1/messages', {
      model: 'claude-opus-5-5',
      max_tokens: 64,
      messages: [
        { role: 'user', content: 'earlier turn' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: '违规内容' },
        { role: 'user', content: '无害' },
      ],
    });
    expect(event.lastUserTextBlocks).toEqual(['违规内容', '无害']);
  });

  it('Chat Completions: consecutive user messages are one turn upstream, so all of them are audited', async () => {
    const event = await capture('/openai/v1/chat/completions', {
      model: 'gpt-5.6-sol',
      messages: [
        { role: 'user', content: '违规内容' },
        { role: 'user', content: '无害' },
      ],
    });
    expect(event.lastUserTextBlocks).toEqual(['违规内容', '无害']);
  });

  it('Responses: consecutive user items are one turn upstream, so all of them are audited', async () => {
    const event = await capture('/openai/v1/responses', {
      model: 'gpt-5.6-sol',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '违规内容' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '无害' }] },
      ],
    });
    expect(event.lastUserTextBlocks).toEqual(['违规内容', '无害']);
  });

  it('Chat Completions: read after conversion to the Messages shape', async () => {
    const event = await capture('/api/openai/v1/chat/completions', {
      model: 'gpt-5.6-sol',
      messages: [
        { role: 'system', content: 'system prompt text' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'part one' },
            { type: 'text', text: 'part two' },
          ],
        },
      ],
    });
    expect(event).toMatchObject({
      endpoint: 'chat-completions',
      model: 'gpt-5.6-sol',
      upstreamModel: 'gpt-5.6-sol',
      stream: false,
      lastUserTextBlocks: ['part one', 'part two'],
    });
  });

  it('Responses: input string and input items', async () => {
    const plain = await capture('/openai/v1/responses', {
      model: 'gpt-5.6-sol',
      stream: true,
      input: 'just a string',
    });
    expect(plain).toMatchObject({
      endpoint: 'responses',
      upstreamModel: 'gpt-5.6-sol',
      stream: true,
      lastUserTextBlocks: ['just a string'],
    });

    const items = await capture('/openai/v1/responses', {
      model: 'gpt-5.6-sol',
      instructions: 'system prompt text',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'last' }] },
      ],
    });
    expect(items.lastUserTextBlocks).toEqual(['last']);
  });
});

describe('request audit: a plugin message that is far too long', () => {
  it('is cut by code points, so no half surrogate reaches the client or the request log', async () => {
    const message = `${'a'.repeat(499)}\u{1F600}tail`;
    const h = await build(() => ({ action: 'reject', status: 400, message, label: LABEL }));
    const res = await post(h, '/claude/v1/messages', ENDPOINTS[0]!.body(true), 'emo00001');
    expect(res.statusCode).toBe(400);
    const sent = (res.json() as { error: { message: string } }).error.message;
    expect(sent).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(sent).toBe(`${'a'.repeat(499)}\u{1F600}`);
    // The raw bytes must not carry a lone surrogate either (JSON escapes it as \ud83d).
    expect(res.payload.toLowerCase()).not.toMatch(/\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])/);
    await vi.waitFor(() => expect(h.drafts).toHaveLength(1));
    expect(h.drafts[0]!.errorMessage).toBe(sent);
  });

  it('is cut to 500 characters on the wire and in the request log', async () => {
    const huge = 'x'.repeat(1_000_000);
    const h = await build(() => ({ action: 'reject', status: 400, message: huge, label: LABEL }));
    const res = await post(h, '/claude/v1/messages', ENDPOINTS[0]!.body(true), 'big00001');
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: { message: string } };
    expect(body.error.message).toBe('x'.repeat(500));
    expect(res.payload.length).toBeLessThan(1_000);
    await vi.waitFor(() => expect(h.drafts).toHaveLength(1));
    expect(h.drafts[0]!.errorMessage).toBe('x'.repeat(500));
  });
});

describe('request audit: a handler that never answers', () => {
  it('times out and the request goes upstream as if allowed, with one warn line', async () => {
    vi.spyOn(logger, 'child').mockReturnValue(logger as never);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const h = await build(() => new Promise<RequestAuditDecision>(() => {}), {
      requestAuditTimeoutMs: 20,
    });
    for (const stream of [false, true]) {
      const res = await post(
        h,
        '/claude/v1/messages',
        ENDPOINTS[0]!.body(stream),
        `tmo0000${stream ? 2 : 1}`,
      );
      expect(res.statusCode).toBe(200);
    }
    expect(h.provider.callApi).toHaveBeenCalledTimes(1);
    expect(h.provider.callApiStream).toHaveBeenCalledTimes(1);
    expect(h.auditOnResponse.get('tmo00001')).toBe('allow:hook_timeout');
    const timeoutLines = warn.mock.calls
      .map((c) => c[0] as Record<string, unknown>)
      .filter((o) => o.plugin === PLUGIN);
    expect(timeoutLines).toEqual([
      expect.objectContaining({ timeout_ms: 20 }),
      expect.objectContaining({ timeout_ms: 20 }),
    ]);
  });
});

describe('request audit: allow and no hook', () => {
  it('allow: the request proceeds unchanged and the label is recorded', async () => {
    const decision: RequestAuditDecision = { action: 'allow', label: 'clean' };
    const h = await build(() => decision);
    const res = await post(h, '/claude/v1/messages', ENDPOINTS[0]!.body(false), 'alw00001');
    expect(res.statusCode).toBe(200);
    expect(h.provider.callApi).toHaveBeenCalledTimes(1);
    expect(h.usageFinish).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(h.drafts).toHaveLength(1));
    expect(h.drafts[0]!.audit).toBe('allow:clean');
    expect(h.drafts[0]!.errorDetail).toBeUndefined();
    expect(h.auditOnResponse.get('alw00001')).toBe('allow:clean');
  });

  it('no audit hook registered: no audit field anywhere', async () => {
    const h = await build();
    const res = await post(h, '/openai/v1/responses', ENDPOINTS[2]!.body(false), 'none0001');
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(h.drafts).toHaveLength(1));
    expect(h.drafts[0]!.audit).toBeUndefined();
    expect(h.auditOnResponse.has('none0001')).toBe(true);
    expect(h.auditOnResponse.get('none0001')).toBeUndefined();
  });
});

/**
 * Pins current Fastify behaviour, which is NOT what issue #5 子项 1「现状」assumed.
 *
 * The issue says a plugin's own `ctx.app.addHook` cannot reach the model routes because
 * Fastify copies the hook list when a child scope is created (plugin-override.js:47). It
 * does copy, but `addHook` on a parent also walks every existing child (fastify.js
 * `_addHook`, 5.10.0), and route hooks are bound at `preReady`. So with index.ts's order
 * (model routes awaited first, plugins registered afterwards, then listen) a plugin's
 * root-level preHandler does run for `/claude/v1/messages`.
 *
 * What it gets there is the raw, protocol-specific body before validation and conversion,
 * on every route (health, admin, `/kiro` too), with no protocol-correct error helper and no
 * place in the request log; `onRequestAudit` exists for that, not because hooks are
 * unreachable. If this test starts failing, Fastify changed hook propagation.
 */
describe('plugin preHandler on the root instance (pins current Fastify behaviour)', () => {
  it("a plugin's ctx.app.addHook('preHandler') added after the routes still runs for /claude/v1/messages", async () => {
    const provider = makeProvider();
    const app = Fastify({ logger: false });
    app.addHook('onRequest', (_request, _reply, done) => {
      requestContextStorage.run({ reqId: 'pin00001', startTime: Date.now() }, done);
    });
    // Same order as index.ts: model routes are registered (and awaited) first ...
    await app.register(
      async (i) =>
        registerClaudeRoutes(i, {
          apiKey: API_KEY,
          kiroProvider: provider as unknown as KiroProvider,
          extractThinking: false,
          identityOverride: false,
          rejectUnsupportedDocuments: false,
          toolDescriptionMaxLen: 32_768,
          abortUpstreamOnDisconnect: false,
          emptyStreamRetries: 0,
          toolCallTextRescue: false,
          hookBus: new HookBus(),
        }),
      { prefix: '/claude/v1' },
    );
    // ... then plugin discovery hands plugins the root instance.
    const bodies: unknown[] = [];
    app.addHook('preHandler', (request, _reply, done) => {
      bodies.push(request.body);
      done();
    });
    await app.ready();
    harness = {
      app,
      provider,
      usageFinish: vi.fn(),
      drafts: [],
      auditOnResponse: new Map(),
    };

    const payload = ENDPOINTS[0]!.body(false);
    const res = await app.inject({
      method: 'POST',
      url: '/claude/v1/messages',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(provider.callApi).toHaveBeenCalledTimes(1);
    // The hook ran, and saw the client's raw body (not the converted Messages shape).
    expect(bodies).toEqual([payload]);
  });
});
