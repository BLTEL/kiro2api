import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PluginContext, PluginLogger, RequestAuditEvent } from '@kiro2claude/plugin-api';
import { afterEach, describe, expect, it } from 'vitest';
import { createRequestAuditHandler } from '../src/audit.js';
import { parseConfig } from '../src/config.js';
import plugin from '../src/index.js';
import { loadKeywordsFile } from '../src/keywords.js';
import { auditHash } from '../src/text.js';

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

const tempDirs: string[] = [];

function writeKeywordFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-audit-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'keywords.json');
  fs.writeFileSync(file, content);
  return file;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function event(
  blocks: string[],
  upstreamModel: string | undefined = 'claude-opus-5.5',
): RequestAuditEvent {
  return {
    endpoint: 'messages',
    model: 'claude-opus-5-5',
    upstreamModel,
    stream: false,
    reqId: 'req-test-1',
    clientKeyId: undefined,
    lastUserTextBlocks: blocks,
  };
}

function handlerFor(env: NodeJS.ProcessEnv, logs?: ReturnType<typeof createLogger>) {
  const log = logs ?? createLogger();
  const config = parseConfig(env, log.logger);
  const keywords = loadKeywordsFile(config.keywordsFile, log.logger);
  return { handler: createRequestAuditHandler(config, keywords, log.logger), log, config };
}

describe('request audit handler — local rules', () => {
  it('observe mode: a keyword hit is recorded and allowed', async () => {
    const file = writeKeywordFile(JSON.stringify({ abuse: ['forbidden phrase'] }));
    const { handler } = handlerFor({
      KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'observe',
      KIRO2CLAUDE_SECURITY_AUDIT_KEYWORDS_FILE: file,
    });
    const decision = await handler(event(['please say a forbidden phrase now']), {} as never);
    expect(decision).toEqual({
      action: 'allow',
      label: 'observe:keyword:abuse',
    });
  });

  it('observe mode: records category, hash prefix and no original text', async () => {
    const file = writeKeywordFile(JSON.stringify({ abuse: ['forbidden phrase'] }));
    const { handler, log } = handlerFor({
      KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'observe',
      KIRO2CLAUDE_SECURITY_AUDIT_KEYWORDS_FILE: file,
    });
    const text = 'please say a forbidden phrase now';
    const decision = await handler(event([text]), {} as never);
    expect(decision.action).toBe('allow');
    const hit = log.info.find((entry) => (entry as { verdict?: string }).verdict === 'hit');
    expect(hit).toMatchObject({
      verdict: 'hit',
      source: 'keyword',
      category: 'abuse',
      hash_prefix: auditHash([text], 12_000).slice(0, 12),
      action: 'observe',
    });
    const serialized = JSON.stringify(log.info);
    expect(serialized).not.toContain('forbidden phrase');
    expect(serialized).not.toContain(text);
  });

  it('pre_block mode: rejects with configured status and message', async () => {
    const file = writeKeywordFile(JSON.stringify({ abuse: ['forbidden phrase'] }));
    const { handler } = handlerFor({
      KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'pre_block',
      KIRO2CLAUDE_SECURITY_AUDIT_KEYWORDS_FILE: file,
      KIRO2CLAUDE_SECURITY_AUDIT_REJECT_STATUS: '451',
      KIRO2CLAUDE_SECURITY_AUDIT_REJECT_MESSAGE: 'Blocked by policy.',
    });
    const decision = await handler(event(['forbidden phrase']), {} as never);
    expect(decision).toEqual({
      action: 'reject',
      status: 451,
      message: 'Blocked by policy.',
      label: 'keyword:abuse',
    });
  });

  it('pre_block mode: a credential hit rejects with the credential category', async () => {
    const { handler } = handlerFor({
      KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'pre_block',
      KIRO2CLAUDE_SECURITY_AUDIT_CREDENTIAL_SCAN: 'true',
    });
    const decision = await handler(event(['password=hunter2']), {} as never);
    expect(decision).toMatchObject({
      action: 'reject',
      label: 'credential:credential',
    });
  });

  it('does not audit models outside the configured list', async () => {
    const { handler, log } = handlerFor({});
    const decision = await handler(event(['forbidden phrase'], 'claude-opus-4.6'), {} as never);
    expect(decision).toEqual({ action: 'allow', label: 'skip:model' });
    expect(log.info).toEqual([]);
  });

  it('treats a turn with only reminder blocks as empty', async () => {
    const { handler } = handlerFor({
      KIRO2CLAUDE_SECURITY_AUDIT_KEYWORDS_FILE: writeKeywordFile('forbidden phrase'),
    });
    const decision = await handler(
      event(['<system-reminder>forbidden phrase</system-reminder>']),
      {} as never,
    );
    expect(decision).toEqual({ action: 'allow', label: 'skip:empty' });
  });

  it('a lone opening reminder tag does not swallow the following user block', async () => {
    const { handler } = handlerFor({
      KIRO2CLAUDE_SECURITY_AUDIT_MODE: 'pre_block',
      KIRO2CLAUDE_SECURITY_AUDIT_KEYWORDS_FILE: writeKeywordFile('forbidden phrase'),
    });
    const decision = await handler(
      event(['<system-reminder>unclosed', 'forbidden phrase here']),
      {} as never,
    );
    expect(decision).toMatchObject({ action: 'reject', label: 'keyword:plain' });
  });
});

function fakeContext(
  env: NodeJS.ProcessEnv,
  log: ReturnType<typeof createLogger>,
  registerHook: PluginContext['registerHook'],
): PluginContext {
  return {
    app: { addHook: () => {} } as unknown as PluginContext['app'],
    logger: log.logger,
    env,
    apiKey: 'host-key',
    registerHook,
    getCapability: () => undefined,
  };
}

describe('plugin registration', () => {
  it('is disabled by default and registers no hook', async () => {
    const log = createLogger();
    const hooks: unknown[] = [];
    const registerHook = {
      onUsageFinish: () => {},
      onRequestAudit: (h: unknown) => hooks.push(h),
    } as unknown as PluginContext['registerHook'];
    await plugin.register(fakeContext({}, log, registerHook));
    expect(hooks).toEqual([]);
    expect(log.info).toContainEqual({ enabled: false });
    expect(log.warn).toEqual([]);
  });

  it('registers the audit hook when enabled and logs counts only', async () => {
    const log = createLogger();
    const file = writeKeywordFile(JSON.stringify({ abuse: ['secret keyword'] }));
    const hooks: unknown[] = [];
    const registerHook = {
      onUsageFinish: () => {},
      onRequestAudit: (h: unknown) => hooks.push(h),
    } as unknown as PluginContext['registerHook'];
    await plugin.register(
      fakeContext(
        {
          KIRO2CLAUDE_SECURITY_AUDIT_ENABLED: 'true',
          KIRO2CLAUDE_SECURITY_AUDIT_KEYWORDS_FILE: file,
          KIRO2CLAUDE_SECURITY_AUDIT_CREDENTIAL_SCAN: 'true',
        },
        log,
        registerHook,
      ),
    );
    expect(hooks).toHaveLength(1);
    expect(JSON.stringify(log.info)).not.toContain('secret keyword');
    expect(JSON.stringify(log.info)).toContain('keyword_count');
  });

  it('warns when the host has no onRequestAudit (plugin-api < 1.1) instead of staying silent', async () => {
    const log = createLogger();
    const registerHook = { onUsageFinish: () => {} } as unknown as PluginContext['registerHook'];
    await plugin.register(
      fakeContext({ KIRO2CLAUDE_SECURITY_AUDIT_ENABLED: 'true' }, log, registerHook),
    );
    expect(
      log.warn.some(
        (entry) => (entry as { required_api?: string }).required_api === 'onRequestAudit',
      ),
    ).toBe(true);
  });

  it('logs api_key_set without the API key value', async () => {
    const log = createLogger();
    const hooks: unknown[] = [];
    const registerHook = {
      onUsageFinish: () => {},
      onRequestAudit: (h: unknown) => hooks.push(h),
    } as unknown as PluginContext['registerHook'];
    await plugin.register(
      fakeContext(
        {
          KIRO2CLAUDE_SECURITY_AUDIT_ENABLED: 'true',
          KIRO2CLAUDE_SECURITY_AUDIT_API_KEY: 'sk-super-secret',
        },
        log,
        registerHook,
      ),
    );
    expect(hooks).toHaveLength(1);
    const startup = log.info.find(
      (entry) => (entry as { api_key_set?: boolean }).api_key_set === true,
    );
    expect(startup).toBeDefined();
    expect(JSON.stringify(log.info) + JSON.stringify(log.warn)).not.toContain('sk-super-secret');
  });

  it('does not load keyword files in api_only mode', async () => {
    const log = createLogger();
    const hooks: unknown[] = [];
    const registerHook = {
      onUsageFinish: () => {},
      onRequestAudit: (h: unknown) => hooks.push(h),
    } as unknown as PluginContext['registerHook'];
    const file = writeKeywordFile(JSON.stringify({ abuse: ['secret keyword'] }));
    await plugin.register(
      fakeContext(
        {
          KIRO2CLAUDE_SECURITY_AUDIT_ENABLED: 'true',
          KIRO2CLAUDE_SECURITY_AUDIT_KEYWORD_MODE: 'api_only',
          KIRO2CLAUDE_SECURITY_AUDIT_KEYWORDS_FILE: file,
        },
        log,
        registerHook,
      ),
    );
    const startup = log.info.find(
      (entry) => (entry as { keyword_count?: number }).keyword_count === 0,
    );
    expect(startup).toBeDefined();
  });
});
