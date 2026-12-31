/**
 * HookBus request-audit rules (issue #5 子项 1):注册顺序调用、第一个 reject 生效、
 * handler 抛错打一行 warn 并放行、没有注册者时不构造事件、status 归一到 4xx。
 */

import type { RequestAuditDecision, RequestAuditEvent } from '@kiro2claude/plugin-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HookBus } from '../../src/plugin-host/index.js';
import { logger } from '../../src/shared/logger.js';
import {
  auditLogValue,
  REQUEST_AUDIT_DEFAULT_MESSAGE,
  REQUEST_AUDIT_TIMEOUT_MS,
} from '../../src/shared/request-audit.js';

const EVENT: RequestAuditEvent = {
  endpoint: 'messages',
  model: 'claude-opus-5-5',
  upstreamModel: 'claude-opus-5.5',
  stream: false,
  reqId: 'req00001',
  clientKeyId: undefined,
  lastUserTextBlocks: ['hello'],
};

const reject = (status: number, label = 'blocked'): RequestAuditDecision => ({
  action: 'reject',
  status,
  message: 'This request cannot be processed.',
  label,
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HookBus.runRequestAudit', () => {
  it('no registered handler: the event is never built and there is no outcome', async () => {
    const bus = new HookBus();
    const build = vi.fn(() => EVENT);
    await expect(bus.runRequestAudit(build)).resolves.toBeUndefined();
    expect(build).not.toHaveBeenCalled();
  });

  it('builds the event once and hands the same object to every handler', async () => {
    const bus = new HookBus();
    const seen: RequestAuditEvent[] = [];
    bus.registerRequestAudit('a', (e) => {
      seen.push(e);
      return { action: 'allow' };
    });
    bus.registerRequestAudit('b', (e) => {
      seen.push(e);
      return { action: 'allow' };
    });
    const build = vi.fn(() => EVENT);
    const outcome = await bus.runRequestAudit(build);
    expect(build).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([EVENT, EVENT]);
    expect(seen[0]).toBe(seen[1]);
    expect(outcome).toEqual({ allowLabels: [] });
  });

  it('calls handlers in registration order; the first reject wins and later ones are skipped', async () => {
    const bus = new HookBus();
    const order: string[] = [];
    bus.registerRequestAudit('first', () => {
      order.push('first');
      return { action: 'allow', label: 'observe:hit' };
    });
    bus.registerRequestAudit('second', async () => {
      order.push('second');
      return reject(451, 'keyword');
    });
    const third = vi.fn(() => {
      order.push('third');
      return reject(451, 'never');
    });
    bus.registerRequestAudit('third', third);

    const outcome = await bus.runRequestAudit(() => EVENT);
    expect(order).toEqual(['first', 'second']);
    expect(third).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      allowLabels: ['observe:hit'],
      rejection: {
        plugin: 'second',
        status: 451,
        message: 'This request cannot be processed.',
        label: 'keyword',
      },
    });
    expect(auditLogValue(outcome!)).toBe('reject:keyword');
  });

  it.each([
    [429, 400],
    [500, 400],
    [503, 400],
    [408, 400],
    [409, 400],
    [302, 400],
    [399, 400],
    [600, 400],
    [Number.NaN, 400],
    [403.5, 400],
    [400, 400],
    // 401 / 403 read as "key revoked" to clients, and a billing relay in front of the
    // gateway drops the account on 403 — never the gateway's own refusal.
    [401, 400],
    [403, 400],
    [413, 413],
    [451, 451],
    [499, 499],
  ])('reject status %s is sent as %s', async (status, expected) => {
    const bus = new HookBus();
    bus.registerRequestAudit('p', () => reject(status));
    const outcome = await bus.runRequestAudit(() => EVENT);
    expect(outcome?.rejection?.status).toBe(expected);
  });

  it('a non-number status from an untyped plugin is sent as 400', async () => {
    const bus = new HookBus();
    bus.registerRequestAudit(
      'js-plugin',
      () => ({ action: 'reject', status: '413', message: 'no', label: 'x' }) as never,
    );
    const outcome = await bus.runRequestAudit(() => EVENT);
    expect(outcome?.rejection?.status).toBe(400);
  });

  it('a throwing handler is logged with one warn line and counts as allow; the next handler still runs', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const bus = new HookBus();
    bus.registerRequestAudit('broken', () => {
      throw new Error('moderation endpoint down');
    });
    const next = vi.fn((): RequestAuditDecision => ({ action: 'allow', label: 'clean' }));
    bus.registerRequestAudit('next', next);

    const outcome = await bus.runRequestAudit(() => EVENT);
    expect(next).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ allowLabels: ['hook_error', 'clean'] });
    expect(auditLogValue(outcome!)).toBe('allow:hook_error,clean');
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      plugin: 'broken',
      err: 'moderation endpoint down',
    });
  });

  it('a rejected promise and a non-decision return value are handled like a throw', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const bus = new HookBus();
    bus.registerRequestAudit('async-broken', async () => {
      throw new Error('boom');
    });
    bus.registerRequestAudit('returns-nothing', () => undefined as never);
    bus.registerRequestAudit('returns-garbage', () => ({ action: 'deny' }) as never);

    const outcome = await bus.runRequestAudit(() => EVENT);
    expect(outcome).toEqual({ allowLabels: ['hook_error', 'hook_error', 'hook_error'] });
    expect(outcome?.rejection).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('a handler that never settles times out after 10 s and counts as allow, with one warn line', async () => {
    expect(REQUEST_AUDIT_TIMEOUT_MS).toBe(10_000);
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const bus = new HookBus();
    bus.registerRequestAudit('stuck', () => new Promise<RequestAuditDecision>(() => {}));
    const next = vi.fn((): RequestAuditDecision => ({ action: 'allow', label: 'clean' }));
    bus.registerRequestAudit('next', next);

    let settled = false;
    const run = bus
      .runRequestAudit(() => EVENT)
      .then((o) => {
        settled = true;
        return o;
      });
    await vi.advanceTimersByTimeAsync(REQUEST_AUDIT_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    expect(next).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await run;

    expect(outcome).toEqual({ allowLabels: ['hook_timeout', 'clean'] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ plugin: 'stuck', timeout_ms: 10_000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a handler that answers in time leaves no timer behind', async () => {
    vi.useFakeTimers();
    const bus = new HookBus();
    bus.registerRequestAudit('quick', async () => ({ action: 'allow' }));
    await bus.runRequestAudit(() => EVENT);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts by code points, never leaving half a surrogate pair', async () => {
    const bus = new HookBus();
    // 499 plain chars + one emoji: a UTF-16 slice(0, 500) would keep the high surrogate only.
    const message = `${'a'.repeat(499)}\u{1F600}tail`;
    bus.registerRequestAudit('p', () => ({
      action: 'reject',
      status: 400,
      message,
      label: 'emoji',
    }));
    const outcome = await bus.runRequestAudit(() => EVENT);
    const sent = outcome?.rejection?.message ?? '';
    expect(sent).not.toMatch(/[\uD800-\uDFFF]/u);
    expect([...sent]).toHaveLength(500);
    expect(sent).toBe(`${'a'.repeat(499)}\u{1F600}`);
    expect(sent.endsWith('\u{1F600}')).toBe(true);
  });

  it('drops an emoji that would not fit whole rather than splitting it', async () => {
    const bus = new HookBus();
    const message = `${'a'.repeat(498)}\u{1F600}\u{1F600}tail`;
    bus.registerRequestAudit('p', () => ({
      action: 'reject',
      status: 400,
      message,
      label: 'emoji',
    }));
    const outcome = await bus.runRequestAudit(() => EVENT);
    const sent = outcome?.rejection?.message ?? '';
    expect(sent).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(sent).toBe(`${'a'.repeat(498)}\u{1F600}\u{1F600}`);
  });

  it('a long message is cut to 500 characters', async () => {
    const bus = new HookBus();
    bus.registerRequestAudit('p', () => ({
      action: 'reject',
      status: 400,
      message: 'x'.repeat(1_000_000),
      label: 'long',
    }));
    const outcome = await bus.runRequestAudit(() => EVENT);
    expect(outcome?.rejection?.message).toBe('x'.repeat(500));
  });

  it('a reject without a usable message gets the neutral default; labels are cut to 64 characters', async () => {
    const bus = new HookBus();
    bus.registerRequestAudit(
      'p',
      () => ({ action: 'reject', status: 400, message: '', label: 'x'.repeat(100) }) as never,
    );
    const outcome = await bus.runRequestAudit(() => EVENT);
    expect(outcome?.rejection?.message).toBe(REQUEST_AUDIT_DEFAULT_MESSAGE);
    expect(outcome?.rejection?.label).toBe('x'.repeat(64));
  });

  it('an allow without a label adds no label', async () => {
    const bus = new HookBus();
    bus.registerRequestAudit('p', () => ({ action: 'allow' }));
    const outcome = await bus.runRequestAudit(() => EVENT);
    expect(outcome).toEqual({ allowLabels: [] });
    expect(auditLogValue(outcome!)).toBe('allow');
  });
});

describe('HookBus.registrarFor', () => {
  it('registers both hook kinds under the plugin name', async () => {
    const bus = new HookBus();
    const registrar = bus.registrarFor('my-plugin');
    registrar.onUsageFinish(() => {});
    registrar.onRequestAudit?.(() => reject(400));
    expect(bus.size()).toBe(1);
    const outcome = await bus.runRequestAudit(() => EVENT);
    expect(outcome?.rejection?.plugin).toBe('my-plugin');
  });
});
