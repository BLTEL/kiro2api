/**
 * The bundled plugins (metering, derived) and the public echo example load unchanged on a
 * 1.1 host: they register through the same per-plugin registrar index.ts hands out, never
 * touch the optional onRequestAudit, and their usage-finish hooks still shape the wire.
 *
 * Imports the plugin sources directly (as `derived-price-coverage.test.ts` does) so the
 * test needs no build of the plugin packages.
 */

import { assertApiVersion, type KiroPlugin, type PluginContext } from '@kiro2claude/plugin-api';
import type { AxiosResponse } from 'axios';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import echoPlugin from '../../../examples/echo-plugin/src/index.js';
import derivedPlugin from '../../../plugin-derived/src/index.js';
import meteringPlugin from '../../../plugin-metering/src/index.js';
import type { KiroProvider } from '../../src/kiro/provider.js';
import { CapabilityRegistry, HookBus } from '../../src/plugin-host/index.js';
import { registerClaudeRoutes } from '../../src/routes/claude.js';
import { requestContextStorage } from '../../src/shared/request-context.js';
import { framesWithMetering } from '../helpers/event-stream.js';

const API_KEY = 'test-key';

function response(data: unknown): AxiosResponse {
  return {
    data: data as AxiosResponse['data'],
    status: 200,
    statusText: 'OK',
    headers: {},
    config: {} as AxiosResponse['config'],
  };
}

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('existing plugins on the 1.1 host', () => {
  it('metering, derived and echo register unchanged and still shape usage', async () => {
    const frames = framesWithMetering({ unit: 'credit', unitPlural: 'credits', usage: 0.5 }, 'ok');
    const provider = {
      callApi: vi.fn(async () => response(Buffer.concat(frames))),
      callApiStream: vi.fn(),
      callMcp: vi.fn(),
    };
    const hookBus = new HookBus();
    const capabilities = new CapabilityRegistry();
    capabilities.register('usage-limits', {
      getUsageLimits: async () => ({ limit: 1000, current: 10 }),
    });
    const warnings: unknown[] = [];
    const pluginLogger = {
      info() {},
      warn: (o: unknown) => warnings.push(o),
      error: (o: unknown) => warnings.push(o),
    };

    app = Fastify({ logger: false });
    app.addHook('onRequest', (_request, _reply, done) => {
      requestContextStorage.run({ reqId: 'plug0001', startTime: Date.now() }, done);
    });
    // index.ts order: model routes first, plugins afterwards.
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
          hookBus,
        }),
      { prefix: '/claude/v1' },
    );

    const plugins: KiroPlugin[] = [meteringPlugin, derivedPlugin, echoPlugin];
    for (const plugin of plugins) {
      const ctx: PluginContext = {
        app: app as unknown as PluginContext['app'],
        logger: pluginLogger,
        env: { KIRO2CLAUDE_DERIVED_INCLUDE_FIELD: 'true' },
        apiKey: API_KEY,
        getCapability: <T>(name: string) => capabilities.get<T>(name),
        registerHook: hookBus.registrarFor(plugin.name),
      };
      assertApiVersion(plugin);
      await plugin.register(ctx);
    }
    await app.ready();

    expect(warnings).toEqual([]);
    expect(hookBus.size()).toBe(3);
    // None of them registered an audit hook: the bus never builds an event.
    const build = vi.fn();
    await expect(hookBus.runRequestAudit(build)).resolves.toBeUndefined();
    expect(build).not.toHaveBeenCalled();

    const res = await app.inject({
      method: 'POST',
      url: '/claude/v1/messages',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
      payload: {
        model: 'claude-opus-5-5',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(res.statusCode).toBe(200);
    const usage = (res.json() as { usage: Record<string, unknown> }).usage;
    expect(usage.kiro_metering).toMatchObject({ usage: 0.5 });
    expect(usage.kiro_derived).toBeDefined();
    expect(usage.echo).toMatchObject({ model: 'claude-opus-5-5' });

    const echo = await app.inject({ method: 'GET', url: '/echo' });
    expect(echo.statusCode).toBe(200);
  });
});
