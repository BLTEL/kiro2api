/**
 * Shared API Key authentication hook, registered as `onRequest`.
 *
 * Validates the API key from the `x-api-key` header or
 * `Authorization: Bearer <token>` header. Used by the Claude, OpenAI, Kiro and
 * admin routes. It runs before the request body is read, so an unauthenticated
 * request is rejected with 401 without the gateway receiving or parsing its body.
 *
 * With `clientKeys` (multi-key mode: account pool with an admin key, Claude and OpenAI
 * routes only) a key other than the system key is looked up there (`ClientKeyStore.resolve`,
 * SHA-256 digests compared in constant time). An enabled match marks the request context with
 * `clientKey` and `stripPluginUsage`: plugin usage extensions carry pool-wide data (the
 * metering plugin's pool quota), which one tenant must not see of the others. Unknown and
 * disabled keys get the same 401 as a wrong key. Without `clientKeys` only the system key
 * passes, exactly as before; `/kiro` and `/admin` never get a resolver.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

import { constantTimeEq, extractApiKey } from './auth.js';
import { authenticationError } from './errors.js';
import { getLogger } from './logger.js';
import { getRequestContext } from './request-context.js';

/** Looks up a non-system client key (`ClientKeyStore`). */
export interface ClientKeyResolver {
  resolve(key: string): { id: string; enabled: boolean } | undefined;
}

/** Build an onRequest hook that checks the incoming request's API key in constant time. */
export function createApiKeyAuthHook(apiKey: string, clientKeys?: ClientKeyResolver) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const key = extractApiKey(request);
    if (key && constantTimeEq(key, apiKey)) {
      return; // Authenticated
    }

    const found = key && clientKeys ? clientKeys.resolve(key) : undefined;
    const ctx = getRequestContext();
    // Without a request context, or without an id to count against, the key's usage could not be
    // recorded and its limit would not hold: refuse rather than serve it unmetered. The store
    // rejects a record without an id when it loads the file; this is the backstop.
    if (found?.enabled && found.id && ctx) {
      ctx.clientKey = { id: found.id };
      ctx.stripPluginUsage = true;
      return;
    }

    getLogger().warn({
      msg: 'authentication failed',
      has_key: !!key,
      source: !key
        ? 'missing_key'
        : !found
          ? 'invalid_key'
          : !found.enabled
            ? 'disabled_key'
            : !found.id
              ? 'key_without_id'
              : 'no_request_context',
      client_key_id: found?.id || undefined,
    });
    reply.status(401).send(authenticationError());
  };
}
