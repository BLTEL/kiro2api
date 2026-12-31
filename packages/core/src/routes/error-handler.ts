/**
 * 全局错误处理器:index.ts 在注册任何路由作用域之前 `app.setErrorHandler(gatewayErrorHandler)`
 * (每条路由在定义时记下当时的处理器,装晚了已定义的路由仍用 Fastify 默认处理器)。
 *
 * 落到这里的是 handler 没接住的东西:路由里意外抛出的异常、请求体 JSON 解析失败、请求体超限。
 * Fastify 默认处理器回 `{statusCode, code, error, message}` 且 message = `err.message`,
 * 既不是两种协议的错误体,又会把内部异常文本带上 wire(违反「响应文案中性化」)。
 *
 * - 错误体按路由前缀选:`/openai/v1`、`/api/openai/v1` 出 OpenAI 体,其余(含 `/claude/v1`、
 *   `/api/claude/v1`、`/kiro`、`/admin`、插件路由)出 Claude 体。
 * - 状态:413 → `request_too_large`;其它 4xx(请求体解析失败等)→ 400 `invalid_request_error`;
 *   其余 → 500 `api_error`。文案全是固定的中性句子,绝不拼 `err.message`。
 * - 日志:客户端造成的 4xx 记 warn,不记 error(日志守卫「网关自己造成的结果不记 error」同理:
 *   不是服务端故障就不该触发告警);500 是真实故障,记 error 并带上原始异常。
 */

import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { createOpenAiError } from '../openai/types.js';
import { createErrorResponse } from '../shared/errors.js';
import { getLogger } from '../shared/logger.js';
import { noteRequestErrorDetail } from '../shared/request-log.js';

const OPENAI_PREFIXES = ['/openai/v1', '/api/openai/v1'];

const INTERNAL_ERROR_MESSAGE = 'Service encountered an internal error.';
const TOO_LARGE_MESSAGE = 'Request body exceeds the maximum allowed size.';

/** Fastify 内置 content-type 解析错误 → 固定文案;没列出的 4xx 一律 `Invalid request.`。 */
const CLIENT_ERROR_MESSAGES: Record<string, string> = {
  FST_ERR_CTP_INVALID_JSON_BODY: 'Request body is not valid JSON.',
  FST_ERR_CTP_EMPTY_JSON_BODY: 'Request body is empty.',
  FST_ERR_CTP_INVALID_MEDIA_TYPE: 'Unsupported Content-Type.',
};

interface ErrorOutcome {
  status: number;
  type: string;
  message: string;
}

function isOpenAiPath(url: string): boolean {
  const pathname = url.split('?', 1)[0] ?? url;
  return OPENAI_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

function classify(error: FastifyError): ErrorOutcome {
  const raw = error.statusCode ?? (error as { status?: unknown }).status;
  if (raw === 413) {
    return { status: 413, type: 'request_too_large', message: TOO_LARGE_MESSAGE };
  }
  if (typeof raw === 'number' && raw >= 400 && raw < 500) {
    const message = (error.code && CLIENT_ERROR_MESSAGES[error.code]) || 'Invalid request.';
    return { status: 400, type: 'invalid_request_error', message };
  }
  return { status: 500, type: 'api_error', message: INTERNAL_ERROR_MESSAGE };
}

export function gatewayErrorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const outcome = classify(error);
  const log = getLogger();
  const detail = error instanceof Error ? error.message : String(error);
  if (outcome.status === 500) {
    log.error({ msg: 'unhandled route error', err: error });
    // 请求日志(/admin)的内部原因列,只给管理员看,不上 wire。
    noteRequestErrorDetail(detail);
  } else {
    log.warn({
      msg: 'request rejected',
      status: outcome.status,
      error_code: error.code,
      error: detail,
    });
  }

  // 响应头已经写出(SSE 已开始)时不能再发错误体:那会把一段 JSON 拼进流里,且 Fastify
  // 不会结束这个响应,客户端一直挂着。只结束流。
  if (reply.raw.headersSent) {
    if (!reply.raw.writableEnded) reply.raw.end();
    return;
  }

  const body = isOpenAiPath(request.url)
    ? createOpenAiError(outcome.message, outcome.type)
    : createErrorResponse(outcome.type, outcome.message);
  reply.status(outcome.status).send(body);
}
