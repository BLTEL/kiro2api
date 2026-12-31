/**
 * Client key quota and usage on the billed routes (`/messages`, `/chat/completions`,
 * `/responses`). The key itself is resolved earlier, in the auth hook (`shared/auth-hook.ts`),
 * which sets `ctx.clientKey`; requests with the system key pass through untouched.
 *
 * - `withClientKeyUsage` wraps a route handler, inside `withRequestLog` so a refusal is in the
 *   request log too. A key whose used credits reached its limit gets 402 `billing_error` before
 *   the handler runs, so nothing goes upstream. `/models` and `count_tokens` are not wrapped.
 *   When the request ends (handler returned and connection closed) it records the call: `ok`
 *   if the status is < 400, no error was noted (`ctx.errored`, also in-band ones) and the
 *   response reached the client in full; otherwise `failed`, disconnects included.
 * - `clientKeyUsageHook` is the `core:client-keys` usage-finish hook. It adds the request's
 *   credits to the key right away, whatever the outcome (the upstream billed them), and sums its
 *   tokens on the context for the call record above.
 *
 * The limit check reads the key's usage in memory: every credit added so far, also what is
 * not on disk yet. It cannot see requests still in flight, whose credits arrive with their
 * hook, so concurrent requests can overshoot the limit (a soft limit; see `ClientKeyStore`).
 */

import type { UsageFinishHook } from '@kiro2claude/plugin-api';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { requestLogUsage } from '../request-log/usage.js';
import { authenticationError } from '../shared/errors.js';
import { getLogger } from '../shared/logger.js';
import { getRequestContext } from '../shared/request-context.js';
import type { ClientKeyStore } from './client-key-store.js';

type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** Neutral: names neither the backend nor the unit. */
export const CLIENT_KEY_LIMIT_MESSAGE =
  'This API key has reached its usage limit. Contact the service administrator.';

/** `(type, message)` → the route's error envelope (Claude or OpenAI shape). */
export type ErrorBody = (type: string, message: string) => unknown;

export function withClientKeyUsage(
  store: ClientKeyStore | undefined,
  errorBody: ErrorBody,
  handler: Handler,
): Handler {
  if (!store) return handler;
  return async (request, reply) => {
    const ctx = getRequestContext();
    const id = ctx?.clientKey?.id;
    if (!ctx || id === undefined) return handler(request, reply);

    const key = store.get(id);
    if (!key?.enabled) {
      // Removed or disabled after the auth hook let it in.
      reply.status(401).send(authenticationError());
      return;
    }
    if (store.isOverLimit(id)) {
      getLogger().warn({
        msg: 'client key over its credit limit',
        client_key_id: id,
        credits: key.usage.credits,
        credit_limit: key.creditLimit,
      });
      reply.status(402).send(errorBody('billing_error', CLIENT_KEY_LIMIT_MESSAGE));
      return;
    }

    let handlerDone = false;
    let delivered: boolean | undefined;
    let recorded = false;
    const record = (): void => {
      if (!handlerDone || delivered === undefined || recorded) return;
      recorded = true;
      const ok = reply.raw.statusCode < 400 && !ctx.errored && delivered;
      const tokens = ctx.clientKeyTokens;
      store.addUsage(id, {
        call: {
          ok,
          inputTokens: tokens?.inputTokens ?? 0,
          outputTokens: tokens?.outputTokens ?? 0,
          cacheReadTokens: tokens?.cacheReadTokens ?? 0,
          cacheWriteTokens: tokens?.cacheWriteTokens ?? 0,
        },
      });
    };
    // `close` rather than onResponse: onResponse never runs when the client disconnects
    // mid-stream, and the drain after it may still bill (same reason as withRequestLog).
    // Whether the response got through is read at `close`: after a disconnect the handler still
    // ends the response once the drain is done, and `writableFinished` turns true then.
    reply.raw.once('close', () => {
      delivered = reply.raw.writableFinished;
      record();
    });
    try {
      await handler(request, reply);
    } finally {
      handlerDone = true;
      record();
    }
  };
}

/** The `core:client-keys` usage-finish hook; registered after the plugins, like the request log's. */
export function clientKeyUsageHook(store: ClientKeyStore): UsageFinishHook {
  return (event) => {
    const ctx = getRequestContext();
    const id = ctx?.clientKey?.id;
    if (!ctx || id === undefined) return;
    store.addUsage(id, { credits: event.getMeta<number>('kiro.creditsUsed') });
    const u = requestLogUsage(event);
    const prev = ctx.clientKeyTokens;
    ctx.clientKeyTokens = {
      inputTokens: (prev?.inputTokens ?? 0) + u.inputTokens,
      outputTokens: (prev?.outputTokens ?? 0) + u.outputTokens,
      cacheReadTokens: (prev?.cacheReadTokens ?? 0) + u.cacheReadTokens,
      cacheWriteTokens: (prev?.cacheWriteTokens ?? 0) + u.cacheWriteTokens,
    };
  };
}
