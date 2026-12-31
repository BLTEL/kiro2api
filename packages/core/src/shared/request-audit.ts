/**
 * Request audit (plugin-api 1.1 `onRequestAudit`): the glue between the three model
 * handlers and the hook bus.
 *
 * Each handler calls `auditRequest` once, after the request is parsed into the Messages
 * shape and before it splits into stream / non-stream (Messages: also before the hosted
 * web_search branch), so one call covers every path to the upstream, the `/api/*`
 * mirrors included (guard: `test/static/request-audit-placement.test.ts`). The handler
 * answers a rejection itself, in its own protocol; this module only decides and records.
 *
 * The rules (order, first reject wins, failures allow) live in `HookBus.runRequestAudit`;
 * the status / message / label clean-up below is applied there to every decision.
 *
 * Lives in `shared/` (the bottom layer): it must not import `claude/` or `openai/`, so
 * messages are typed structurally and the upstream model id comes from the caller.
 */

import type {
  RequestAuditDecision,
  RequestAuditEndpoint,
  RequestAuditEvent,
} from '@kiro2claude/plugin-api';
import { getLogger } from './logger.js';
import { getRequestContext } from './request-context.js';
import { noteRequestErrorDetail } from './request-log.js';

/** Sent when a rejecting plugin gives no usable message. Neutral on purpose. */
export const REQUEST_AUDIT_DEFAULT_MESSAGE = 'This request cannot be processed.';

/** Label recorded for a handler that threw or returned no decision (it counts as allow). */
export const REQUEST_AUDIT_HOOK_ERROR_LABEL = 'hook_error';

/**
 * Longest the host waits for one audit handler. A handler that has not answered by then
 * counts as allow (label `hook_timeout`, one warn line), so a hung plugin cannot hold
 * requests open forever. A constant on purpose: a plugin that calls a slow service sets
 * its own, shorter timeout.
 */
export const REQUEST_AUDIT_TIMEOUT_MS = 10_000;

/** Label recorded for a handler that did not answer within the timeout (it counts as allow). */
export const REQUEST_AUDIT_TIMEOUT_LABEL = 'hook_timeout';

/**
 * Longest message a rejecting plugin can put on the wire, in code points. It is sent
 * verbatim, so an unbounded one would let a plugin ship megabytes to the client (and
 * into the admin request log) on every refusal.
 */
const MAX_MESSAGE_LENGTH = 500;

/**
 * Cut `text` to `MAX_MESSAGE_LENGTH` **code points**, same unit as the tool-description
 * cap in `convertTools`. A UTF-16 `slice` would split a surrogate pair at the boundary
 * and send half of one, which clients render as a replacement character. UTF-16 .length
 * is always >= the code-point count, so the cheap check skips the common case without
 * materializing a code-point array for every refusal.
 */
function capMessage(text: string): string {
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  const chars = [...text];
  return chars.length > MAX_MESSAGE_LENGTH ? chars.slice(0, MAX_MESSAGE_LENGTH).join('') : text;
}

const MAX_LABEL_LENGTH = 64;
const MAX_AUDIT_VALUE_LENGTH = 200;

/**
 * 4xx statuses an audit must not send, because of what they mean to everything in front
 * of the gateway:
 *   - 401 / 403: clients read them as "the API key is gone" and stop retrying with it;
 *     a billing relay in front of the gateway additionally drops the gateway account
 *     out of rotation on 403. A refused request is neither.
 *   - 408 / 409 / 429: SDKs retry them on their own, turning one refusal into a loop
 *     against an audit that will refuse again.
 * They all become 400.
 */
const FORBIDDEN_4XX: ReadonlySet<number> = new Set([401, 403, 408, 409, 429]);

export interface RequestAuditRejection {
  readonly plugin: string;
  readonly status: number;
  readonly message: string;
  readonly label: string;
}

export interface RequestAuditOutcome {
  /** Labels of the allowing handlers, in call order; `hook_error` / `hook_timeout` for a handler that failed. */
  readonly allowLabels: readonly string[];
  readonly rejection?: RequestAuditRejection;
}

/** What `auditRequest` needs from the bus; `HookBus` implements it. */
export interface RequestAuditRunner {
  runRequestAudit(buildEvent: () => RequestAuditEvent): Promise<RequestAuditOutcome | undefined>;
}

/** Any status outside 400–499, and every `FORBIDDEN_4XX` one, becomes 400. */
export function normalizeRejectStatus(status: unknown): number {
  if (typeof status !== 'number' || !Number.isInteger(status)) return 400;
  if (status < 400 || status > 499 || FORBIDDEN_4XX.has(status)) return 400;
  return status;
}

export function normalizeLabel(label: unknown): string | undefined {
  if (typeof label !== 'string') return undefined;
  const trimmed = label.trim();
  return trimmed === '' ? undefined : trimmed.slice(0, MAX_LABEL_LENGTH);
}

/** A rejection with its status, message and label cleaned up. */
export function normalizeRejection(
  plugin: string,
  decision: Extract<RequestAuditDecision, { action: 'reject' }>,
): RequestAuditRejection {
  const message =
    typeof decision.message === 'string' && decision.message.trim() !== ''
      ? capMessage(decision.message)
      : REQUEST_AUDIT_DEFAULT_MESSAGE;
  return {
    plugin,
    status: normalizeRejectStatus(decision.status),
    message,
    label: normalizeLabel(decision.label) ?? 'unlabeled',
  };
}

/** Value of the `audit` log field / request-log column: `reject:<label>` or `allow[:labels]`. */
export function auditLogValue(outcome: RequestAuditOutcome): string {
  const value = outcome.rejection
    ? `reject:${outcome.rejection.label}`
    : outcome.allowLabels.length > 0
      ? `allow:${outcome.allowLabels.join(',')}`
      : 'allow';
  return value.slice(0, MAX_AUDIT_VALUE_LENGTH);
}

/** Text blocks of one message: string content is one block; tool results, images and documents are skipped. */
function textBlocksOf(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content as unknown[]) {
    if (block === null || typeof block !== 'object') continue;
    const { type, text } = block as { type?: unknown; text?: unknown };
    if (type === 'text' && typeof text === 'string') texts.push(text);
  }
  return texts;
}

/**
 * The user text this request sends upstream as the current turn, in order: the text
 * blocks of every `user` message after the last `assistant` one.
 *
 * Mirrors `convertRequest` (claude/converter.ts, step 4.6), which sends that whole run of
 * user messages as ONE currentMessage; auditing only the last user message would let
 * `[user: bad, user: harmless]` through. `role:"system"` messages do not end the run
 * (the converter folds them into the adjacent user message, `foldSystemMessages`) and
 * their text is not included, like system prompts. A request that ends in assistant
 * content (prefill / continuation) audits the user run before that content; the
 * converter puts its own fixed continuation text in the current turn. Kept in step
 * with the converter by `test/routes/request-audit.test.ts` (bypass cases).
 */
export function currentTurnUserTextBlocks(
  messages: readonly { role: string; content: unknown }[],
): string[] {
  const lastUser = messages.findLastIndex((m) => m.role === 'user');
  if (lastUser < 0) return [];
  const lastAssistant = messages.findLastIndex((m, i) => i < lastUser && m.role === 'assistant');
  const texts: string[] = [];
  for (const m of messages.slice(lastAssistant + 1, lastUser + 1)) {
    if (m.role === 'user') texts.push(...textBlocksOf(m.content));
  }
  return texts;
}

/** Keep the audit outcome for the access-log line (`index.ts` onResponse) and the request log. */
function noteAudit(value: string): void {
  const ctx = getRequestContext();
  if (!ctx) return;
  ctx.audit = value;
  if (ctx.requestLog) ctx.requestLog.audit = value;
}

export interface RequestAuditInput {
  endpoint: RequestAuditEndpoint;
  model: string;
  /** `mapModel(model)`; undefined for a model the gateway does not know. */
  upstreamModel: string | undefined;
  stream: boolean;
  messages: readonly { role: string; content: unknown }[];
}

/**
 * Run the audit hooks for one model request. Returns the rejection the handler must
 * answer (and then return), or undefined to go on. Without a registered hook nothing
 * is built or recorded.
 */
export async function auditRequest(
  bus: RequestAuditRunner,
  input: RequestAuditInput,
): Promise<{ status: number; message: string } | undefined> {
  const outcome = await bus.runRequestAudit(() => ({
    endpoint: input.endpoint,
    model: input.model,
    upstreamModel: input.upstreamModel,
    stream: input.stream,
    reqId: getRequestContext()?.reqId ?? '',
    clientKeyId: undefined,
    lastUserTextBlocks: currentTurnUserTextBlocks(input.messages),
  }));
  if (!outcome) return undefined;
  noteAudit(auditLogValue(outcome));
  const rejection = outcome.rejection;
  if (!rejection) return undefined;
  // A policy outcome, not a fault: warn, never error. The label is the plugin's summary;
  // user text never goes into the log.
  noteRequestErrorDetail('audit_rejected');
  getLogger().warn({
    msg: 'request rejected by audit hook',
    plugin: rejection.plugin,
    audit_label: rejection.label,
    status: rejection.status,
    endpoint: input.endpoint,
  });
  return { status: rejection.status, message: rejection.message };
}
