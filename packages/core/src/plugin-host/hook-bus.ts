import type {
  HookRegistrar,
  RequestAuditDecision,
  RequestAuditEvent,
  RequestAuditHook,
  UsageFinishHook,
} from '@kiro2claude/plugin-api';
import { getLogger } from '../shared/logger.js';
import {
  normalizeLabel,
  normalizeRejection,
  REQUEST_AUDIT_HOOK_ERROR_LABEL,
  REQUEST_AUDIT_TIMEOUT_LABEL,
  REQUEST_AUDIT_TIMEOUT_MS,
  type RequestAuditOutcome,
  type RequestAuditRunner,
} from '../shared/request-audit.js';
import type { UsageFinishEventImpl } from './usage-finish-event.js';

interface RegisteredHook {
  pluginName: string;
  handler: UsageFinishHook;
}

interface RegisteredAuditHook {
  pluginName: string;
  handler: RequestAuditHook;
}

const TIMED_OUT = Symbol('request-audit-timeout');

/** `promise`, or `TIMED_OUT` once `ms` passed first; the timer never outlives the race. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface HookBusOptions {
  /** Per-handler request-audit timeout; tests only, production keeps `REQUEST_AUDIT_TIMEOUT_MS`. */
  requestAuditTimeoutMs?: number;
}

function isDecision(value: unknown): value is RequestAuditDecision {
  if (value === null || typeof value !== 'object') return false;
  const action = (value as { action?: unknown }).action;
  return action === 'allow' || action === 'reject';
}

/**
 * HookBus collects plugin-registered handlers and invokes them sequentially
 * during wire finalization, in registration order (= the loader's dependsOn
 * topological order). Sequential so that order is deterministic: for the same
 * extension namespace the later hook's write wins, and conflicting standard
 * field overrides are attributed in order.
 */
export class HookBus implements RequestAuditRunner {
  readonly #usageFinish: RegisteredHook[] = [];
  readonly #requestAudit: RegisteredAuditHook[] = [];
  readonly #requestAuditTimeoutMs: number;

  constructor(options: HookBusOptions = {}) {
    this.#requestAuditTimeoutMs = options.requestAuditTimeoutMs ?? REQUEST_AUDIT_TIMEOUT_MS;
  }

  /** The `registerHook` a plugin gets in its context: every hook lands under its name. */
  registrarFor(pluginName: string): HookRegistrar {
    return {
      onUsageFinish: (handler) => this.registerUsageFinish(pluginName, handler),
      onRequestAudit: (handler) => this.registerRequestAudit(pluginName, handler),
    };
  }

  /** Plugin-facing: register a usage-finish handler. */
  registerUsageFinish(pluginName: string, handler: UsageFinishHook): void {
    this.#usageFinish.push({ pluginName, handler });
  }

  /** Plugin-facing: register a request-audit handler. */
  registerRequestAudit(pluginName: string, handler: RequestAuditHook): void {
    this.#requestAudit.push({ pluginName, handler });
  }

  /**
   * Host-facing: run the request-audit handlers in registration order, before a model
   * request goes upstream. Undefined without any handler, and then `buildEvent` is not
   * called, so an unaudited gateway pays nothing. The first reject wins and the
   * remaining handlers are skipped. A handler that throws, returns no decision, or has
   * not answered within `REQUEST_AUDIT_TIMEOUT_MS` is logged at warn and counts as allow
   * (same as onUsageFinish: one plugin's failure must not take requests down; a late
   * answer is ignored). Statuses, messages and labels are cleaned up by
   * `normalizeRejection` / `normalizeLabel`.
   */
  async runRequestAudit(
    buildEvent: () => RequestAuditEvent,
  ): Promise<RequestAuditOutcome | undefined> {
    if (this.#requestAudit.length === 0) return undefined;
    const event = buildEvent();
    const allowLabels: string[] = [];
    for (const { pluginName, handler } of this.#requestAudit) {
      let decision: RequestAuditDecision;
      try {
        // Promise.resolve().then: a synchronous throw lands in the same catch as a rejection.
        const result: unknown = await withTimeout(
          Promise.resolve().then(() => handler(event)),
          this.#requestAuditTimeoutMs,
        );
        if (result === TIMED_OUT) {
          getLogger().warn({
            msg: 'request-audit hook timed out — allowing the request',
            plugin: pluginName,
            timeout_ms: this.#requestAuditTimeoutMs,
          });
          allowLabels.push(REQUEST_AUDIT_TIMEOUT_LABEL);
          continue;
        }
        if (!isDecision(result)) throw new TypeError('handler returned no audit decision');
        decision = result;
      } catch (err) {
        getLogger().warn({
          msg: 'request-audit hook failed — allowing the request',
          plugin: pluginName,
          err: err instanceof Error ? err.message : String(err),
        });
        allowLabels.push(REQUEST_AUDIT_HOOK_ERROR_LABEL);
        continue;
      }
      if (decision.action === 'reject') {
        return { allowLabels, rejection: normalizeRejection(pluginName, decision) };
      }
      const label = normalizeLabel(decision.label);
      if (label !== undefined) allowLabels.push(label);
    }
    return { allowLabels };
  }

  /** Host-facing: run all registered usage-finish handlers in order. */
  async runUsageFinish(event: UsageFinishEventImpl): Promise<void> {
    for (const { pluginName, handler } of this.#usageFinish) {
      event._setActivePlugin(pluginName);
      try {
        const result = handler(event);
        if (result instanceof Promise) await result;
      } catch (err) {
        // One plugin's failure must not break finalization: the upstream call
        // already succeeded (and may be billed), so the wire must still ship.
        // An uncaught throw here would 500 a billed request on the non-stream
        // path and leave the SSE truncated (no message_stop) on the stream
        // path. Log and continue to the next plugin instead of aborting.
        getLogger().warn({
          msg: 'usage-finish hook failed — skipping this plugin',
          plugin: pluginName,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  size(): number {
    return this.#usageFinish.length;
  }
}

export class HookExecutionError extends Error {
  constructor(
    public readonly pluginName: string,
    public readonly cause: unknown,
  ) {
    super(`hook execution failed in plugin "${pluginName}"`);
    this.name = 'HookExecutionError';
  }
}
