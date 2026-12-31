/**
 * Gateway assembled like index.ts for client-key tests: root onRequest ALS context, onSend
 * error-body note, the four model prefixes (the `/api/*` ones mark `stripPluginUsage`), `/kiro`,
 * a `ClientKeyStore` in a temp dir, and the usage-finish hooks in index.ts order (plugins first,
 * then `core:client-keys` and `core:request-log`). The upstream is a stub.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UsageFinishEvent } from '@kiro2claude/plugin-api';
import type { AxiosResponse } from 'axios';
import Fastify, { type FastifyInstance } from 'fastify';
import { ClientKeyStore } from '../../src/keys/client-key-store.js';
import { clientKeyUsageHook } from '../../src/keys/client-key-usage.js';
import type { KiroProvider } from '../../src/kiro/provider.js';
import type { TokenSource } from '../../src/kiro/token-source.js';
import { HookBus } from '../../src/plugin-host/index.js';
import { entryFromDraft, type NewRequestLogEntry } from '../../src/request-log/store.js';
import { requestLogUsage } from '../../src/request-log/usage.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { gatewayErrorHandler } from '../../src/routes/error-handler.js';
import { registerKiroRoutes } from '../../src/routes/kiro.js';
import { registerOpenAiRoutes } from '../../src/routes/openai.js';
import {
  getRequestContext,
  type RequestContext,
  requestContextStorage,
} from '../../src/shared/request-context.js';
import {
  noteErrorResponseBody,
  noteRequestLog,
  setRequestLogSink,
} from '../../src/shared/request-log.js';
import { framesWithMetering } from './event-stream.js';

export const SYSTEM_KEY = 'sk-system-key-for-tests';

export function metering(usage: number) {
  return { unit: 'credit', unitPlural: 'credits', usage };
}

export function response(data: unknown, status = 200): AxiosResponse {
  return {
    data: data as AxiosResponse['data'],
    status,
    statusText: 'OK',
    headers: {},
    config: {} as AxiosResponse['config'],
  };
}

export async function* slowStream(frames: Buffer[], delayMs: number): AsyncIterable<Buffer> {
  for (const f of frames) {
    yield f;
    await new Promise((r) => setTimeout(r, delayMs));
  }
}

/** What the stub upstream sends back; `body` is the serialized upstream request. */
export type Upstream = (body: string, stream: boolean) => Buffer[] | Promise<Buffer[]>;

export interface ClientKeysApp {
  app: FastifyInstance;
  store: ClientKeyStore | undefined;
  /** File the store writes to (exists only after a write). */
  file: string;
  /** Upstream requests, in order. */
  upstreamBodies: string[];
  contexts: RequestContext[];
  entries: NewRequestLogEntry[];
  usageLimitsCalls: number;
  close(): Promise<void>;
}

export interface BuildOptions {
  /** false = no store: single-credential mode, or pool mode without multi-key. */
  withStore?: boolean;
  upstream?: Upstream;
  /** Stream frame delay (ms). */
  delayMs?: number;
  /** Register a plugin that adds a `kiro_metering` usage extension. */
  extensionPlugin?: boolean;
  /**
   * Register a plugin that overrides standard usage fields, like `plugin-derived` in override
   * mode. Only the fields given are overridden.
   */
  overridePlugin?: { input?: number; read?: number; write?: number };
  /** Bounded retry budget for empty upstream streams (`Config.emptyStreamRetries`). */
  emptyStreamRetries?: number;
}

export async function buildClientKeysApp(opts: BuildOptions = {}): Promise<ClientKeysApp> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-keys-app-'));
  const file = path.join(dir, 'client-keys.json');
  const store = opts.withStore === false ? undefined : new ClientKeyStore(file);
  store?.load();
  const upstreamBodies: string[] = [];
  const contexts: RequestContext[] = [];
  const entries: NewRequestLogEntry[] = [];
  const upstream: Upstream = opts.upstream ?? (() => framesWithMetering(metering(0.25), 'hello'));
  const delayMs = opts.delayMs ?? 0;

  setRequestLogSink((draft) => entries.push(entryFromDraft(draft, (id) => id)));
  const app = Fastify({ logger: false });
  app.setErrorHandler(gatewayErrorHandler);
  app.addHook('onRequest', (_request, reply, done) => {
    const ctx: RequestContext = { reqId: 'req', startTime: Date.now() };
    contexts.push(ctx);
    reply.raw.once('close', () => {
      ctx.closed = true;
    });
    requestContextStorage.run(ctx, done);
  });
  app.addHook('onSend', (_request, reply, payload, done) => {
    if (reply.statusCode >= 400 && typeof payload === 'string') noteErrorResponseBody(payload);
    done(null, payload);
  });

  const hookBus = new HookBus();
  if (opts.extensionPlugin) {
    hookBus.registerUsageFinish('metering', (event: UsageFinishEvent) => {
      event.addExtension('kiro_metering', { pool_used: 123 });
    });
  }
  const override = opts.overridePlugin;
  if (override) {
    hookBus.registerUsageFinish('derived', (event: UsageFinishEvent) => {
      const why = 'test override';
      if (override.input !== undefined) {
        event.overrideStandardField('input_tokens', override.input, why);
      }
      if (override.read !== undefined) {
        event.overrideStandardField('cache_read_input_tokens', override.read, why);
      }
      if (override.write !== undefined) {
        event.overrideStandardField('cache_creation_input_tokens', override.write, why);
      }
    });
  }
  if (store) hookBus.registerUsageFinish('core:client-keys', clientKeyUsageHook(store));
  hookBus.registerUsageFinish('core:request-log', (event) => {
    noteRequestLog({ usage: requestLogUsage(event) });
  });

  const provider = {
    callApi: async (body: string) => {
      upstreamBodies.push(body);
      return response(Buffer.concat(await upstream(body, false)));
    },
    callApiStream: async (body: string) => {
      upstreamBodies.push(body);
      return response(slowStream(await upstream(body, true), delayMs));
    },
  } as unknown as KiroProvider;
  const deps = {
    apiKey: SYSTEM_KEY,
    clientKeys: store,
    kiroProvider: provider,
    extractThinking: false,
    identityOverride: false,
    rejectUnsupportedDocuments: false,
    toolDescriptionMaxLen: 32_768,
    abortUpstreamOnDisconnect: false,
    emptyStreamRetries: opts.emptyStreamRetries ?? 0,
    toolCallTextRescue: false,
    hookBus,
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
  const result: ClientKeysApp = {
    app,
    store,
    file,
    upstreamBodies,
    contexts,
    entries,
    usageLimitsCalls: 0,
    async close() {
      setRequestLogSink(undefined);
      await app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  await app.register(
    async (i) =>
      registerKiroRoutes(i, {
        apiKey: SYSTEM_KEY,
        tokenManager: {
          getUsageLimits: async () => {
            result.usageLimitsCalls += 1;
            return { usageBreakdownList: [] };
          },
        } as unknown as TokenSource,
      }),
    { prefix: '/kiro' },
  );
  await app.ready();
  return result;
}

export const PREFIXES = ['/claude/v1', '/api/claude/v1', '/openai/v1', '/api/openai/v1'] as const;

/** The billed routes under each prefix, with a minimal request body. */
export function billedRoutes(): { url: string; payload: Record<string, unknown> }[] {
  const claude = {
    model: 'claude-opus-5-5',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'hi' }],
  };
  const chat = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] };
  const responses = { model: 'claude-opus-5-5', input: 'hi' };
  return [
    { url: '/claude/v1/messages', payload: claude },
    { url: '/api/claude/v1/messages', payload: claude },
    { url: '/openai/v1/chat/completions', payload: chat },
    { url: '/api/openai/v1/chat/completions', payload: chat },
    { url: '/openai/v1/responses', payload: responses },
    { url: '/api/openai/v1/responses', payload: responses },
  ];
}
