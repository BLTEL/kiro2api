/**
 * Claude-compatible HTTP routes. Mounted at `/claude/v1` by the caller.
 *
 *   - `GET  /models`
 *   - `POST /messages`
 *   - `POST /messages/count_tokens`
 *
 * All routes require API key authentication via the `x-api-key` header
 * or `Authorization: Bearer <token>`.
 */

import fastifyCors from '@fastify/cors';
import type { FastifyInstance } from 'fastify';

import { countTokens, createPostMessages, getModels } from '../claude/handlers.js';
import type { ClientKeyStore } from '../keys/client-key-store.js';
import { withClientKeyUsage } from '../keys/client-key-usage.js';
import type { KiroProvider } from '../kiro/provider.js';
import { DEFAULT_REQUEST_BODY_LIMIT_MB } from '../model/schemas/config-schema.js';
import type { HookBus } from '../plugin-host/index.js';
import { createApiKeyAuthHook } from '../shared/auth-hook.js';
import { createErrorResponse } from '../shared/errors.js';
import { withRequestLog } from '../shared/request-log.js';

/** Request body limit when `deps.bodyLimit` is unset (bytes; same default as `KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB`). */
export const DEFAULT_BODY_LIMIT_BYTES = DEFAULT_REQUEST_BODY_LIMIT_MB * 1024 * 1024;

// Local proxy — allow all origins so any downstream Claude SDK client can call it.
const corsOptions = {
  origin: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-api-key',
    'anthropic-version',
    'anthropic-beta',
  ],
};

export interface ClaudeRoutesDeps {
  /** API key used to authenticate incoming requests (the system key) */
  apiKey: string;
  /**
   * Client keys besides the system key (multi-key mode: pool with an admin key). Unset = only
   * `apiKey` is accepted. See `shared/auth-hook.ts` and `keys/client-key-usage.ts`.
   */
  clientKeys?: ClientKeyStore;
  /** KiroProvider used to call the upstream API */
  kiroProvider: KiroProvider;
  /** Whether to extract thinking blocks from non-streaming responses */
  extractThinking: boolean;
  /** 详见 `Config.identityOverride`。 */
  identityOverride: boolean;
  /** 详见 `Config.rejectUnsupportedDocuments`。 */
  rejectUnsupportedDocuments: boolean;
  /** 详见 `Config.toolDescriptionMaxLen`。tool description 截断上限(code points)。 */
  toolDescriptionMaxLen: number;
  /** 详见 `Config.abortUpstreamOnDisconnect`。断连时主动 abort 上游(省 credit)。 */
  abortUpstreamOnDisconnect: boolean;
  /** 详见 `Config.emptyStreamRetries`。空流有界重试次数。 */
  emptyStreamRetries: number;
  /** 详见 `Config.captureEmptyDir`。诊断用空流抓包目录,留空则不抓。 */
  captureEmptyDir?: string;
  /** 详见 `Config.toolCallTextRescue`。泄漏工具调用文本救援 + 历史去污染。 */
  toolCallTextRescue: boolean;
  /** Plugin hook bus — passed to handlers for usage wire format shaping. */
  hookBus: HookBus;
  /** 详见 `Config.requestBodyLimitBytes`。模型路由的请求体上限(字节);未设 = `DEFAULT_BODY_LIMIT_BYTES`。 */
  bodyLimit?: number;
}

export async function registerClaudeRoutes(
  fastify: FastifyInstance,
  deps: ClaudeRoutesDeps,
): Promise<void> {
  await fastify.register(fastifyCors, corsOptions);

  // 鉴权在 onRequest:读请求体之前就拒掉没带 / 带错 Key 的请求(挂 preHandler 会先读完、解析完
  // 最大到上限的请求体再回 401,超限时回的还是 413)。cors 先注册,预检照常在它的 onRequest 里应答。
  fastify.addHook('onRequest', createApiKeyAuthHook(deps.apiKey, deps.clientKeys));

  // `ClaudeRoutesDeps` is a structural supertype of `PostMessagesDeps` — the
  // extra `apiKey` field is harmless since interfaces aren't strict.
  const postMessagesHandler = createPostMessages(deps);
  const bodyLimit = deps.bodyLimit ?? DEFAULT_BODY_LIMIT_BYTES;

  // 只有计费路由查 Key 的额度、记用量;/models 和 count_tokens 不拦。
  fastify.get('/models', getModels);
  fastify.post(
    '/messages',
    { bodyLimit },
    withRequestLog(withClientKeyUsage(deps.clientKeys, createErrorResponse, postMessagesHandler)),
  );
  fastify.post('/messages/count_tokens', { bodyLimit }, countTokens);
}
