/**
 * OpenAI-compatible HTTP routes. Mounted at `/openai/v1` (完整 usage) and
 * `/api/openai/v1` (去泄漏镜像) by the caller.
 *
 *   - `GET  /models`
 *   - `POST /chat/completions`
 *
 * 鉴权与 Claude 路由相同:`KIRO2CLAUDE_API_KEY`,多 Key 模式下再加 `deps.clientKeys` 里的 Key
 * (`Authorization: Bearer` 或 `x-api-key`)。deps 复用 `ClaudeRoutesDeps`(与 Claude 完全同集)。
 */

import fastifyCors from '@fastify/cors';
import type { FastifyInstance } from 'fastify';
import { type ErrorBody, withClientKeyUsage } from '../keys/client-key-usage.js';
import { createPostChatCompletions, getOpenAiModels } from '../openai/handlers.js';
import { createPostResponses } from '../openai/responses/handlers.js';
import { createOpenAiError } from '../openai/types.js';
import { createApiKeyAuthHook } from '../shared/auth-hook.js';
import { withRequestLog } from '../shared/request-log.js';
import { type ClaudeRoutesDeps, DEFAULT_BODY_LIMIT_BYTES } from './claude.js';

const corsOptions = {
  origin: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
};

export async function registerOpenAiRoutes(
  fastify: FastifyInstance,
  deps: ClaudeRoutesDeps,
): Promise<void> {
  await fastify.register(fastifyCors, corsOptions);

  // 鉴权在 onRequest:读请求体之前就拒掉没带 / 带错 Key 的请求(挂 preHandler 会先读完、解析完
  // 最大到上限的请求体再回 401,超限时回的还是 413)。cors 先注册,预检照常在它的 onRequest 里应答。
  fastify.addHook('onRequest', createApiKeyAuthHook(deps.apiKey, deps.clientKeys));

  // `ClaudeRoutesDeps` 是 `PostMessagesDeps` 的结构超集(多一个 apiKey)。
  const postChatCompletions = createPostChatCompletions(deps);
  const bodyLimit = deps.bodyLimit ?? DEFAULT_BODY_LIMIT_BYTES;
  const openAiError: ErrorBody = (type, message) => createOpenAiError(message, type);
  const billed = (handler: Parameters<typeof withRequestLog>[0]) =>
    withRequestLog(withClientKeyUsage(deps.clientKeys, openAiError, handler));

  fastify.get('/models', getOpenAiModels);
  fastify.post('/chat/completions', { bodyLimit }, billed(postChatCompletions));
  // Responses API(Codex CLI 走这条;wire_api=responses)。
  fastify.post('/responses', { bodyLimit }, billed(createPostResponses(deps)));
}
