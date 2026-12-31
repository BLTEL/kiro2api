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
 * - 状态:只有 Fastify 自己的错误(`code` 以 `FST_ERR_` 开头)按它的 statusCode 分:
 *   413 → `request_too_large`,其它 4xx(请求体解析失败等)→ 400 `invalid_request_error`。
 *   其余一律 500 `api_error`。别的异常带的 `.status` / `.statusCode` 不可信:`KiroHttpError`、
 *   axios 错误带的是**上游**的状态码,照它分会把上游 401/403 回成 400、还只记 warn。
 *   例外:客户端在请求体传完之前断开时,Fastify 交来的是请求流的 `ECONNRESET`(它补了
 *   statusCode 400,没有 FST_ERR_ 码)。这是客户端造成的,按 400 处理、记 warn;响应也已经
 *   送不到了。判据要两条同时成立:
 *   - HTTP 报文没收完(`request.raw.complete === false`)。不能用 `readableAborted`:没有
 *     请求体的请求(GET、`content-length: 0`)从不消费请求流,客户端断开后它也是 true,
 *     handler 随后抛的真实故障就被错记成 400 + warn;报文收完后再断开,`complete` 仍是 true。
 *   - 连接确实断了(`request.raw.destroyed === true`,客户端断开后 Node 会销毁 req)。只看
 *     `complete` 不够:插件挂在根实例上的 onRequest / preParsing hook 在读请求体之前抛错时,
 *     报文同样没收完,但客户端还连着,那是真实故障。
 *   都用 `===` 比较:`app.inject()` 造的请求对象没有 `complete` 字段(undefined),那里也
 *   不存在断连。
 *   文案全是固定的中性句子,绝不拼 `err.message`。
 * - 回 500:落到这里的是网关没分类的异常,算网关自己的故障。上游状态码怎么映射(401/403、
 *   5xx 压成 502 等,见 AGENTS.md「错误流转」)由调用点负责:`claude/error-mapper.ts`、
 *   `routes/kiro.ts` `translateUsageError`。这里不重做那套映射,只保证不把它们当成客户端错误。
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

function isFastifyError(error: FastifyError): boolean {
  return typeof error.code === 'string' && error.code.startsWith('FST_ERR_');
}

function classify(error: FastifyError, request: FastifyRequest): ErrorOutcome {
  if (isFastifyError(error)) {
    const status = error.statusCode;
    if (status === 413) {
      return { status: 413, type: 'request_too_large', message: TOO_LARGE_MESSAGE };
    }
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const message = CLIENT_ERROR_MESSAGES[error.code] ?? 'Invalid request.';
      return { status: 400, type: 'invalid_request_error', message };
    }
  }
  if (request.raw.complete === false && request.raw.destroyed === true) {
    return { status: 400, type: 'invalid_request_error', message: 'Invalid request.' };
  }
  return { status: 500, type: 'api_error', message: INTERNAL_ERROR_MESSAGE };
}

export function gatewayErrorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const outcome = classify(error, request);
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
