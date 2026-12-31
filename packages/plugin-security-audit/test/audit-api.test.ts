import type { PluginLogger, RequestAuditEvent } from '@kiro2claude/plugin-api';
import { describe, expect, it, vi } from 'vitest';
import { type AuditRuntime, createRequestAuditHandler } from '../src/audit.js';
import { HashBlacklist } from '../src/blacklist.js';
import { parseConfig } from '../src/config.js';
import { EMPTY_KEYWORD_SET, parseKeywordSource } from '../src/keywords.js';
import type { ModerationOutcome } from '../src/moderation.js';
import { ObserveQueue } from '../src/observe-queue.js';
import { auditHash } from '../src/text.js';
import { VerdictCache } from '../src/verdict-cache.js';

function createLogger(): {
  logger: PluginLogger;
  info: object[];
  warn: object[];
  debug: object[];
  error: object[];
} {
  const info: object[] = [];
  const warn: object[] = [];
  const debug: object[] = [];
  const error: object[] = [];
  return {
    logger: {
      info: (obj) => info.push(obj),
      warn: (obj) => warn.push(obj),
      error: (obj) => error.push(obj),
      debug: (obj) => debug.push(obj),
    },
    info,
    warn,
    debug,
    error,
  };
}

function event(blocks: string[], upstreamModel = 'claude-opus-5.5'): RequestAuditEvent {
  return {
    endpoint: 'messages',
    model: 'claude-opus-5-5',
    upstreamModel,
    stream: false,
    reqId: 'req-api-1',
    clientKeyId: undefined,
    lastUserTextBlocks: blocks,
  };
}

function makeRuntime(moderate: (input: string) => Promise<ModerationOutcome>) {
  const cache = new VerdictCache({ ttlMs: 60_000, maxEntries: 100 });
  const blacklist = new HashBlacklist({ filePath: '' });
  const observeQueue = new ObserveQueue({ capacity: 100, workers: 4 });
  const runtime: AuditRuntime = {
    moderate,
    cache,
    blacklist,
    observeQueue,
  };
  return { runtime, cache, blacklist, observeQueue };
}

function handlerFor(
  env: NodeJS.ProcessEnv,
  runtime: AuditRuntime | undefined,
  keywords = EMPTY_KEYWORD_SET,
) {
  const log = createLogger();
  const config = parseConfig(env, log.logger);
  const handler = createRequestAuditHandler(config, keywords, log.logger, runtime);
  return { handler, log, config };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const PRE_BLOCK = {
  KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'pre_block',
  KIRO2CLAUDE_SECURITY_AUDIT_API_KEY: 'sk-test-key',
};

describe('moderation pipeline — pre_block', () => {
  it('rejects a moderation hit, caches it and records it in the blacklist', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: true,
        category: 'hate',
      }),
    );
    const { runtime, cache, blacklist } = makeRuntime(moderate);
    const { handler, log } = handlerFor(PRE_BLOCK, runtime);
    const text = 'hateful text';
    const decision = await handler(event([text]));
    expect(decision).toEqual({
      action: 'reject',
      status: 400,
      message: 'This request cannot be processed.',
      label: 'moderation:hate',
    });
    expect(moderate).toHaveBeenCalledWith(text);
    const hash = auditHash([text], 12_000);
    expect(cache.get(hash)).toEqual({ hit: true, category: 'hate' });
    expect(blacklist.has(hash.slice(0, 12))).toBe(true);
    expect(log.info).toContainEqual(
      expect.objectContaining({
        verdict: 'hit',
        source: 'moderation',
        category: 'hate',
        action: 'reject',
        hash_prefix: hash.slice(0, 12),
      }),
    );
    const serialized = JSON.stringify(log.info) + JSON.stringify(log.warn);
    expect(serialized).not.toContain(text);
    expect(serialized).not.toContain('sk-test-key');
  });

  it('a blacklist hit skips the moderation API', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: true,
        category: 'hate',
      }),
    );
    const { runtime, blacklist } = makeRuntime(moderate);
    const text = 'same text';
    const prefix = auditHash([text], 12_000).slice(0, 12);
    blacklist.add(prefix, 'hate');
    const { handler } = handlerFor(PRE_BLOCK, runtime);
    const decision = await handler(event([text]));
    expect(decision).toMatchObject({ action: 'reject', label: 'blacklist:hate' });
    expect(moderate).not.toHaveBeenCalled();
  });

  it('a cached hit skips the moderation API when the blacklist is off', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: true,
        category: 'hate',
      }),
    );
    const { runtime, cache } = makeRuntime(moderate);
    const text = 'cached text';
    const hash = auditHash([text], 12_000);
    cache.set(hash, { hit: true, category: 'hate' });
    const { handler } = handlerFor(
      { ...PRE_BLOCK, KIRO2CLAUDE_SECURITY_AUDIT_HASH_BLACKLIST: 'false' },
      runtime,
    );
    const decision = await handler(event([text]));
    expect(decision).toMatchObject({ action: 'reject', label: 'cache:hate' });
    expect(moderate).not.toHaveBeenCalled();
  });

  it('does not cache an API failure', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'error',
        reason: 'timeout',
        status: undefined,
      }),
    );
    const { runtime, cache } = makeRuntime(moderate);
    const text = 'text';
    const { handler } = handlerFor(PRE_BLOCK, runtime);
    expect(await handler(event([text]))).toEqual({ action: 'allow', label: 'error:timeout' });
    expect(await handler(event([text]))).toEqual({ action: 'allow', label: 'error:timeout' });
    expect(moderate).toHaveBeenCalledTimes(2);
    expect(cache.get(auditHash([text], 12_000))).toBeUndefined();
  });

  it('a clean moderation verdict is cached and allows the request', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: false,
        category: undefined,
      }),
    );
    const { runtime, cache } = makeRuntime(moderate);
    const text = 'clean text';
    const { handler } = handlerFor(PRE_BLOCK, runtime);
    const first = await handler(event([text]));
    expect(first).toEqual({ action: 'allow', label: 'clean' });
    expect(cache.get(auditHash([text], 12_000))).toEqual({ hit: false });
    const second = await handler(event([text]));
    expect(second).toEqual({ action: 'allow', label: 'clean' });
    expect(moderate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no_key', undefined],
    ['timeout', undefined],
    ['http_status', 500],
    ['malformed_response', 200],
    ['network', undefined],
    ['inflight_full', undefined],
  ] as const)('FAIL_MODE=open allows after %s', async (reason, status) => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'error',
        reason,
        status,
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const { handler, log } = handlerFor(PRE_BLOCK, runtime);
    const decision = await handler(event(['text']));
    expect(decision).toEqual({ action: 'allow', label: `error:${reason}` });
    expect(log.warn).toContainEqual(
      expect.objectContaining({ verdict: 'error', reason, action: 'allow' }),
    );
  });

  it.each([
    ['no_key', undefined],
    ['timeout', undefined],
    ['http_status', 500],
    ['malformed_response', 200],
    ['network', undefined],
    ['inflight_full', undefined],
  ] as const)('FAIL_MODE=closed rejects after %s', async (reason, status) => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'error',
        reason,
        status,
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const { handler } = handlerFor(
      { ...PRE_BLOCK, KIRO2CLAUDE_SECURITY_AUDIT_FAIL_MODE: 'closed' },
      runtime,
    );
    const decision = await handler(event(['text']));
    expect(decision).toEqual({
      action: 'reject',
      status: 400,
      message: 'This request cannot be processed.',
      label: `error:${reason}`,
    });
  });
});

describe('moderation pipeline — observe', () => {
  it('allows immediately, runs the API check in the background and records a hit', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: true,
        category: 'violence',
      }),
    );
    const { runtime, cache, blacklist } = makeRuntime(moderate);
    const { handler, log } = handlerFor(
      {
        KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'observe',
        KIRO2CLAUDE_SECURITY_AUDIT_API_KEY: 'sk-test-key',
      },
      runtime,
    );
    const text = 'violent text';
    const decision = await handler(event([text]));
    expect(decision).toEqual({ action: 'allow', label: 'observe:queued' });
    await waitFor(() =>
      log.info.some((entry) => (entry as { verdict?: string }).verdict === 'hit'),
    );
    const hash = auditHash([text], 12_000);
    expect(cache.get(hash)).toEqual({ hit: true, category: 'violence' });
    expect(blacklist.has(hash.slice(0, 12))).toBe(true);
    expect(log.info).toContainEqual(
      expect.objectContaining({
        verdict: 'hit',
        source: 'moderation',
        category: 'violence',
        action: 'observe',
      }),
    );
  });

  it('never rejects on an API failure, even with FAIL_MODE=closed', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'error',
        reason: 'timeout',
        status: undefined,
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const { handler, log } = handlerFor(
      {
        KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'observe',
        KIRO2CLAUDE_SECURITY_AUDIT_API_KEY: 'sk-test-key',
        KIRO2CLAUDE_SECURITY_AUDIT_FAIL_MODE: 'closed',
      },
      runtime,
    );
    const decision = await handler(event(['text']));
    expect(decision).toEqual({ action: 'allow', label: 'observe:queued' });
    await waitFor(() =>
      log.warn.some((entry) => (entry as { reason?: string }).reason === 'timeout'),
    );
  });

  it('records skip:queue_full when the background queue is full', async () => {
    const { runtime } = makeRuntime(async () => ({ kind: 'ok', hit: false, category: undefined }));
    const fullQueue = { enqueue: () => false } as unknown as ObserveQueue;
    const { handler, log } = handlerFor(
      {
        KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'observe',
        KIRO2CLAUDE_SECURITY_AUDIT_API_KEY: 'sk-test-key',
      },
      { ...runtime, observeQueue: fullQueue },
    );
    const decision = await handler(event(['text']));
    expect(decision).toEqual({ action: 'allow', label: 'skip:queue_full' });
    expect(log.warn).toContainEqual(
      expect.objectContaining({ verdict: 'skip', reason: 'queue_full' }),
    );
  });
});

describe('moderation pipeline — rule ordering', () => {
  it('local rules scan the full text while the moderation input is truncated', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: false,
        category: undefined,
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const log = createLogger();
    const keywords = parseKeywordSource(
      JSON.stringify({ abuse: ['forbidden phrase'] }),
      log.logger,
    );
    const { handler } = handlerFor(
      {
        ...PRE_BLOCK,
        KIRO2CLAUDE_SECURITY_AUDIT_KEYWORD_MODE: 'keyword_only',
        KIRO2CLAUDE_SECURITY_AUDIT_MAX_TEXT_CHARS: '10',
      },
      runtime,
      keywords,
    );
    const longText = `${'a'.repeat(20_000)} forbidden phrase`;
    const decision = await handler(event([longText]));
    expect(decision).toMatchObject({ action: 'reject', label: 'keyword:abuse' });

    const moderate2 = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: false,
        category: undefined,
      }),
    );
    const { runtime: runtime2 } = makeRuntime(moderate2);
    const { handler: handler2 } = handlerFor(
      { ...PRE_BLOCK, KIRO2CLAUDE_SECURITY_AUDIT_MAX_TEXT_CHARS: '10' },
      runtime2,
    );
    await handler2(event(['0123456789abcdef']));
    expect(moderate2).toHaveBeenCalledWith('0123456789');
  });

  it('a keyword hit short-circuits before the moderation API', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: false,
        category: undefined,
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const log = createLogger();
    const keywords = parseKeywordSource(
      JSON.stringify({ abuse: ['forbidden phrase'] }),
      log.logger,
    );
    const { handler } = handlerFor(PRE_BLOCK, runtime, keywords);
    const decision = await handler(event(['forbidden phrase']));
    expect(decision).toMatchObject({ action: 'reject', label: 'keyword:abuse' });
    expect(moderate).not.toHaveBeenCalled();
  });

  it('a credential hit short-circuits before the moderation API', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: false,
        category: undefined,
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const { handler } = handlerFor(
      { ...PRE_BLOCK, KIRO2CLAUDE_SECURITY_AUDIT_CREDENTIAL_SCAN: 'true' },
      runtime,
    );
    const decision = await handler(event(['password=hunter2']));
    expect(decision).toMatchObject({ action: 'reject', label: 'credential:credential' });
    expect(moderate).not.toHaveBeenCalled();
  });

  it('keyword_only never calls the moderation API', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: true,
        category: 'hate',
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const { handler } = handlerFor(
      { ...PRE_BLOCK, KIRO2CLAUDE_SECURITY_AUDIT_KEYWORD_MODE: 'keyword_only' },
      runtime,
    );
    const decision = await handler(event(['anything']));
    expect(decision).toEqual({ action: 'allow', label: 'clean' });
    expect(moderate).not.toHaveBeenCalled();
  });

  it('api_only skips local keywords and calls the moderation API', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: false,
        category: undefined,
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const log = createLogger();
    const keywords = parseKeywordSource(
      JSON.stringify({ abuse: ['forbidden phrase'] }),
      log.logger,
    );
    const { handler } = handlerFor(
      { ...PRE_BLOCK, KIRO2CLAUDE_SECURITY_AUDIT_KEYWORD_MODE: 'api_only' },
      runtime,
      keywords,
    );
    const decision = await handler(event(['forbidden phrase']));
    expect(decision).toEqual({ action: 'allow', label: 'clean' });
    expect(moderate).toHaveBeenCalledTimes(1);
  });

  it('all-zero thresholds skip the moderation API', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: true,
        category: 'hate',
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const zero = {
      harassment: 0,
      'harassment/threatening': 0,
      hate: 0,
      'hate/threatening': 0,
      'self-harm': 0,
      'self-harm/intent': 0,
      'self-harm/instructions': 0,
      sexual: 0,
      'sexual/minors': 0,
      violence: 0,
      'violence/graphic': 0,
      illicit: 0,
      'illicit/violent': 0,
    };
    const { handler } = handlerFor(
      { ...PRE_BLOCK, KIRO2CLAUDE_SECURITY_AUDIT_THRESHOLDS: JSON.stringify(zero) },
      runtime,
    );
    const decision = await handler(event(['text']));
    expect(decision).toEqual({ action: 'allow', label: 'clean' });
    expect(moderate).not.toHaveBeenCalled();
  });

  it('does not audit other models', async () => {
    const moderate = vi.fn(
      async (): Promise<ModerationOutcome> => ({
        kind: 'ok',
        hit: true,
        category: 'hate',
      }),
    );
    const { runtime } = makeRuntime(moderate);
    const { handler } = handlerFor(PRE_BLOCK, runtime);
    const decision = await handler(event(['text'], 'gpt-5.6-sol'));
    expect(decision).toEqual({ action: 'allow', label: 'skip:model' });
    expect(moderate).not.toHaveBeenCalled();
  });
});
