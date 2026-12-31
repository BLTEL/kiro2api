/**
 * Per-request record for the admin request log (`/admin` → 请求日志).
 *
 * `withRequestLog` opens a draft on the request context when a model route
 * handler starts; the pipeline fills in what it learns along the way
 * (`noteRequestLog`, `noteAccountAttempt`, `noteFirstToken`). The draft is
 * handed to the sink exactly once, after BOTH the handler has returned and the
 * response has finished: after a client disconnect the stream keeps draining
 * upstream and only bills (usage-finish hook) once the response is long gone.
 *
 * Only metadata is recorded, never request or response bodies.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { getLogger } from './logger.js';
import { getRequestContext } from './request-context.js';

export interface RequestLogUsage {
  /** Uncached input; 0 under local accounting, where every prompt token is a cache read or write. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Context size reported by the upstream (`kiro.inputTokens`). */
  contextTokens: number;
  credits?: number;
  meteringLost: boolean;
  /**
   * Where the input / cache split came from: exact prompt count with the split fixed by the
   * credits (`exact`), the gateway's own cache model (`local`), the derived plugin's credit
   * inversion (`derived`, also every row logged before local accounting), or neither (`raw`:
   * whole context as input).
   */
  accounting?: 'exact' | 'local' | 'derived' | 'raw';
}

/**
 * What the four usage fields on the wire actually said, whatever produced them: the downstream
 * cache simulation, a plugin override, or the gateway's own accounting. `RequestLogUsage` stays
 * the gateway's own numbers, which is what the account was billed, so the difference between the
 * two is the margin. Recorded with the simulation off as well, so the columns are comparable
 * across the switch.
 *
 * Kept beside `usage` rather than inside it: the usage-finish hook writes `usage` and the wire
 * payload is built after it, so one field would overwrite the other.
 */
export interface RequestLogBilled {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * Why the pool put a request on its account (`AccountPool`):
 * - `sticky`: the conversation's own account (also while it is on a throttle hold);
 * - `spilled`: the own account already had `poolMaxInflight` in flight, this one request went to
 *   a quieter account and the conversation keeps its account;
 * - `moved`: the own account left rotation (disabled, cooling, excluded after a fault, model not
 *   offered); the new account is chosen as for `content` / `new`. Chosen by load, the
 *   conversation is bound to it; chosen by content, the old binding is dropped and none is made;
 * - `root`: a new subagent conversation, started on its root conversation's account;
 * - `content`: a conversation without an account yet, sent to the account whose upstream cache
 *   holds the longest prefix of this prompt (beyond the tool list), among accounts with room and
 *   no hold. The conversation is not bound to it: the next turn finds it again by content while
 *   the cache lives, and is placed by load once the cache is cold;
 * - `new`: a conversation without an account and no such cache hit: least loaded account.
 */
export type PoolPick = 'sticky' | 'spilled' | 'moved' | 'root' | 'content' | 'new';

export interface RequestLogDraft {
  reqId: string;
  startedAt: number;
  method: string;
  path: string;
  clientIp: string;
  userAgent?: string;
  model?: string;
  stream: boolean;
  /** `adaptive` / `disabled` for Claude models; unset for GPT and non-native models. */
  thinking?: string;
  effort?: string;
  /** Pool accounts in the order they were tried; the last one served the request. */
  accountIds: string[];
  firstTokenAt?: number;
  stopReason?: string;
  toolNames?: string[];
  emptyAttempts?: number;
  /** Upstream throttles (429 / capacity) retried on the same account inside the gateway. */
  throttleRetries?: number;
  /** Total ms this request waited inside the gateway for throttle holds. */
  throttleWaitMs?: number;
  /** Why the pool chose the serving account; unset without a pool. */
  poolPick?: PoolPick;
  /** Whether the client identified its conversation; set by the Claude route only. */
  hasSession?: boolean;
  /** Client key of the request (`ctx.clientKey`); unset for the system key. */
  clientKeyId?: string;
  /**
   * The downstream cache simulation's verdict for this request: `on`, or why it was not
   * simulated (`claude/cache-sim/meter.ts`). Unset while the simulation is off.
   */
  cacheSim?: string;
  usage?: RequestLogUsage;
  /** Usage as it went on the wire; see {@link RequestLogBilled}. */
  billed?: RequestLogBilled;
  errorType?: string;
  errorMessage?: string;
  /** Internal cause (upstream error code / provider error); admin-only, never sent to clients. */
  errorDetail?: string;
  statusCode?: number;
  finishedAt?: number;
  clientDisconnected?: boolean;
  handlerDone: boolean;
  /** Request-audit outcome, see `RequestContext.audit`; unset without an audit hook. */
  audit?: string;
}

export type RequestLogPatch = Partial<
  Pick<
    RequestLogDraft,
    | 'thinking'
    | 'effort'
    | 'stopReason'
    | 'toolNames'
    | 'emptyAttempts'
    | 'usage'
    | 'billed'
    | 'cacheSim'
    | 'errorType'
    | 'errorMessage'
    | 'errorDetail'
  >
>;

type Sink = (draft: RequestLogDraft) => void;

let sink: Sink | undefined;
const written = new WeakSet<RequestLogDraft>();

/** Installed once at startup; without a sink, model routes keep no draft at all. */
export function setRequestLogSink(fn: Sink | undefined): void {
  sink = fn;
}

function currentDraft(): RequestLogDraft | undefined {
  return getRequestContext()?.requestLog;
}

export function noteRequestLog(patch: RequestLogPatch): void {
  const draft = currentDraft();
  if (draft) Object.assign(draft, patch);
}

/**
 * Error info is first-writer-wins: the specific cause beats the generic envelope seen later.
 * Also marks the request context as errored (`ctx.errored`), with or without a draft.
 */
export function noteRequestError(type: string, message: string, detail?: string): void {
  const ctx = getRequestContext();
  if (ctx) ctx.errored = true;
  const draft = ctx?.requestLog;
  if (!draft || draft.errorType !== undefined) return;
  draft.errorType = type;
  draft.errorMessage = message;
  if (detail !== undefined) draft.errorDetail ??= detail;
}

export function noteRequestErrorDetail(detail: string): void {
  const draft = currentDraft();
  if (draft) draft.errorDetail ??= detail;
}

/**
 * Routing facts of the request: kept on the request context for the access log line
 * (`index.ts` onResponse) and on the admin request-log draft.
 */
export function noteRouting(fields: { poolPick?: PoolPick; hasSession?: boolean }): void {
  const ctx = getRequestContext();
  if (!ctx) return;
  for (const target of ctx.requestLog ? [ctx, ctx.requestLog] : [ctx]) {
    if (fields.poolPick !== undefined) target.poolPick = fields.poolPick;
    if (fields.hasSession !== undefined) target.hasSession = fields.hasSession;
  }
}

export function noteAccountAttempt(accountId: string): void {
  currentDraft()?.accountIds.push(accountId);
}

export function noteThrottleRetry(): void {
  const draft = currentDraft();
  if (draft) draft.throttleRetries = (draft.throttleRetries ?? 0) + 1;
}

export function noteThrottleWait(ms: number): void {
  const draft = currentDraft();
  if (draft) draft.throttleWaitMs = (draft.throttleWaitMs ?? 0) + Math.max(0, Math.round(ms));
}

export function noteFirstToken(): void {
  const draft = currentDraft();
  if (draft && draft.firstTokenAt === undefined) draft.firstTokenAt = Date.now();
}

function flush(draft: RequestLogDraft): void {
  if (!draft.handlerDone || draft.finishedAt === undefined || written.has(draft)) return;
  written.add(draft);
  try {
    sink?.(draft);
  } catch (err) {
    getLogger().warn({
      msg: 'request log write failed',
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The response is finished, or the client went away before it was. */
function finishResponse(draft: RequestLogDraft, reply: FastifyReply): void {
  if (draft.finishedAt !== undefined) return;
  draft.finishedAt = Date.now();
  draft.statusCode = reply.raw.statusCode;
  draft.clientDisconnected = !reply.raw.writableFinished;
  flush(draft);
}

/** Error envelope of a >= 400 JSON response body (Claude and OpenAI shapes both carry `error.type` / `error.message`). */
export function noteErrorResponseBody(payload: string): void {
  if (!currentDraft()) return;
  let body: { error?: { type?: unknown; message?: unknown } };
  try {
    body = JSON.parse(payload);
  } catch {
    return;
  }
  const type = body?.error?.type;
  const message = body?.error?.message;
  if (typeof type === 'string') noteRequestError(type, typeof message === 'string' ? message : '');
}

/** Wraps a model route handler so its request gets a draft and is written when done. */
export function withRequestLog(
  handler: (request: FastifyRequest, reply: FastifyReply) => Promise<void>,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (request, reply) => {
    const ctx = getRequestContext();
    if (!sink || !ctx) return handler(request, reply);
    const body = (request.body ?? {}) as { model?: unknown; stream?: unknown };
    const userAgent = request.headers['user-agent'];
    const draft: RequestLogDraft = {
      reqId: ctx.reqId,
      startedAt: ctx.startTime,
      method: request.method,
      path: request.url,
      clientIp: request.ip,
      userAgent: typeof userAgent === 'string' ? userAgent : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
      stream: body.stream === true,
      clientKeyId: ctx.clientKey?.id,
      accountIds: [],
      handlerDone: false,
    };
    ctx.requestLog = draft;
    // `close` rather than Fastify's onResponse: onResponse only runs on `finish`,
    // which never comes when the client disconnects mid-stream.
    reply.raw.once('close', () => finishResponse(draft, reply));
    try {
      await handler(request, reply);
    } finally {
      draft.handlerDone = true;
      flush(draft);
    }
  };
}
