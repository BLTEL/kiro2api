import type { Agent } from 'node:https';
import axios from 'axios';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

/**
 * OpenAI moderation client (`POST {API_BASE_URL}/v1/moderations`).
 *
 * Deliberately outside the account pool: the moderation call is not account
 * traffic and never uses an account's egress. `proxy: false` stops axios from
 * picking up HTTP(S)_PROXY from the environment; only the explicitly
 * configured `API_PROXY_URL` is used (HTTP / HTTPS / SOCKS).
 *
 * Responses are never logged by this module — a 401 body from a relay can
 * echo the key (requirement in issue #5). Callers only get a verdict or a
 * failure reason plus, for HTTP failures, the status code.
 */

export const MODERATION_CATEGORIES = [
  'harassment',
  'harassment/threatening',
  'hate',
  'hate/threatening',
  'self-harm',
  'self-harm/intent',
  'self-harm/instructions',
  'sexual',
  'sexual/minors',
  'violence',
  'violence/graphic',
  'illicit',
  'illicit/violent',
] as const;

export type ModerationCategory = (typeof MODERATION_CATEGORIES)[number];

/** Default threshold for every category when `THRESHOLDS` is not set. */
export const DEFAULT_MODERATION_THRESHOLD = 0.5;

export const DEFAULT_MODERATION_THRESHOLDS: Readonly<Record<ModerationCategory, number>> = {
  harassment: DEFAULT_MODERATION_THRESHOLD,
  'harassment/threatening': DEFAULT_MODERATION_THRESHOLD,
  hate: DEFAULT_MODERATION_THRESHOLD,
  'hate/threatening': DEFAULT_MODERATION_THRESHOLD,
  'self-harm': DEFAULT_MODERATION_THRESHOLD,
  'self-harm/intent': DEFAULT_MODERATION_THRESHOLD,
  'self-harm/instructions': DEFAULT_MODERATION_THRESHOLD,
  sexual: DEFAULT_MODERATION_THRESHOLD,
  'sexual/minors': DEFAULT_MODERATION_THRESHOLD,
  violence: DEFAULT_MODERATION_THRESHOLD,
  'violence/graphic': DEFAULT_MODERATION_THRESHOLD,
  illicit: DEFAULT_MODERATION_THRESHOLD,
  'illicit/violent': DEFAULT_MODERATION_THRESHOLD,
};

export type ModerationFailureReason =
  | 'no_key'
  | 'timeout'
  | 'http_status'
  | 'malformed_response'
  | 'network'
  | 'inflight_full';

export type ModerationOutcome =
  | {
      readonly kind: 'ok';
      readonly hit: boolean;
      readonly category: string | undefined;
    }
  | {
      readonly kind: 'error';
      readonly reason: ModerationFailureReason;
      readonly status: number | undefined;
    };

export interface ModerationVerdict {
  readonly hit: boolean;
  readonly category: string | undefined;
}

export interface ModerationClientOptions {
  readonly apiKey: string;
  /** Origin without `/v1`, e.g. `https://api.openai.com`. */
  readonly baseUrl: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly maxInflight: number;
  /** Empty = direct connection. */
  readonly proxyUrl: string;
  readonly thresholds: Readonly<Record<string, number>>;
}

/**
 * Apply the configured thresholds to one `/v1/moderations` response body.
 * Returns undefined when the body is not the expected shape (all 13 category
 * scores must be numbers in [0, 1]); extra categories are ignored. A
 * threshold of 0 means "do not judge this category".
 */
export function evaluateModerationResult(
  body: unknown,
  thresholds: Readonly<Record<string, number>>,
): ModerationVerdict | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const results = (body as { results?: unknown }).results;
  if (!Array.isArray(results) || results.length !== 1) return undefined;
  const first: unknown = results[0];
  if (first === null || typeof first !== 'object' || Array.isArray(first)) return undefined;
  const scores = (first as { category_scores?: unknown }).category_scores;
  if (scores === null || typeof scores !== 'object' || Array.isArray(scores)) return undefined;
  const record = scores as Record<string, unknown>;
  let hit = false;
  let category: string | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const name of MODERATION_CATEGORIES) {
    const score = record[name];
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
      return undefined;
    }
    const threshold = thresholds[name] ?? 0;
    if (threshold > 0 && score >= threshold && score > bestScore) {
      hit = true;
      bestScore = score;
      category = name;
    }
  }
  return { hit, category };
}

interface ProxyAgents {
  readonly httpAgent?: Agent;
  readonly httpsAgent?: Agent;
}

function buildProxyAgents(proxyUrl: string, targetUrl: string): ProxyAgents {
  if (proxyUrl === '') return {};
  let targetProtocol: string;
  try {
    targetProtocol = new URL(targetUrl).protocol;
  } catch {
    return {};
  }
  if (/^socks(?:4|5|5h)?:/i.test(proxyUrl)) {
    const agent = new SocksProxyAgent(proxyUrl) as unknown as Agent;
    return { httpAgent: agent, httpsAgent: agent };
  }
  if (/^https?:/i.test(proxyUrl)) {
    if (targetProtocol === 'http:') {
      return { httpAgent: new HttpProxyAgent(proxyUrl) as unknown as Agent };
    }
    return { httpsAgent: new HttpsProxyAgent(proxyUrl) as unknown as Agent };
  }
  return {};
}

export class ModerationClient {
  readonly #options: ModerationClientOptions;
  readonly #httpAgent: Agent | undefined;
  readonly #httpsAgent: Agent | undefined;
  #inflight = 0;

  constructor(options: ModerationClientOptions) {
    this.#options = options;
    const agents = buildProxyAgents(options.proxyUrl, options.baseUrl);
    this.#httpAgent = agents.httpAgent;
    this.#httpsAgent = agents.httpsAgent;
  }

  /** Number of moderation requests currently in flight (tests / diagnostics). */
  get inflight(): number {
    return this.#inflight;
  }

  async moderate(input: string): Promise<ModerationOutcome> {
    const options = this.#options;
    if (options.apiKey === '') return { kind: 'error', reason: 'no_key', status: undefined };
    if (this.#inflight >= options.maxInflight) {
      return { kind: 'error', reason: 'inflight_full', status: undefined };
    }
    this.#inflight++;
    try {
      let response: { status: number; data: unknown };
      try {
        response = await axios.post(
          `${options.baseUrl}/v1/moderations`,
          { model: options.model, input },
          {
            headers: {
              Authorization: `Bearer ${options.apiKey}`,
              'Content-Type': 'application/json',
            },
            timeout: options.timeoutMs,
            // Never let HTTP(S)_PROXY put an implicit proxy in front of the call.
            proxy: false,
            validateStatus: () => true,
            ...(this.#httpAgent === undefined ? {} : { httpAgent: this.#httpAgent }),
            ...(this.#httpsAgent === undefined ? {} : { httpsAgent: this.#httpsAgent }),
          },
        );
      } catch (err) {
        const code = axios.isAxiosError(err) ? err.code : undefined;
        if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
          return { kind: 'error', reason: 'timeout', status: undefined };
        }
        return { kind: 'error', reason: 'network', status: undefined };
      }
      if (response.status < 200 || response.status >= 300) {
        return { kind: 'error', reason: 'http_status', status: response.status };
      }
      const verdict = evaluateModerationResult(response.data, options.thresholds);
      if (verdict === undefined) {
        return { kind: 'error', reason: 'malformed_response', status: response.status };
      }
      return { kind: 'ok', hit: verdict.hit, category: verdict.category };
    } finally {
      this.#inflight--;
    }
  }
}
