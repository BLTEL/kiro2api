/**
 * Shared API Key authentication hook, registered as `onRequest`.
 *
 * Validates the API key from the `x-api-key` header or
 * `Authorization: Bearer <token>` header. Used by the Claude, OpenAI, Kiro and
 * admin routes. It runs before the request body is read, so an unauthenticated
 * request is rejected with 401 without the gateway receiving or parsing its body.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

import { constantTimeEq, extractApiKey } from './auth.js';
import { authenticationError } from './errors.js';
import { getLogger } from './logger.js';

/** Build an onRequest hook that checks the incoming request's API key in constant time. */
export function createApiKeyAuthHook(apiKey: string) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const key = extractApiKey(request);
    if (key && constantTimeEq(key, apiKey)) {
      return; // Authenticated
    }

    getLogger().warn({
      msg: 'authentication failed',
      has_key: !!key,
      source: key ? 'invalid_key' : 'missing_key',
    });
    reply.status(401).send(authenticationError());
  };
}
