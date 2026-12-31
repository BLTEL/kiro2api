import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MODERATION_THRESHOLDS,
  evaluateModerationResult,
  MODERATION_CATEGORIES,
  ModerationClient,
} from '../src/moderation.js';

interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let server: http.Server | undefined;

afterEach(async () => {
  if (server === undefined) return;
  const closing = server;
  server = undefined;
  await new Promise<void>((resolve) => closing.close(() => resolve()));
});

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => resolve(body));
  });
}

async function listen(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  server = s;
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

function scores(overrides: Record<string, number> = {}): Record<string, number> {
  return Object.fromEntries(
    MODERATION_CATEGORIES.map((category) => [category, overrides[category] ?? 0.01]),
  );
}

function responseBody(overrides: Record<string, number> = {}): string {
  const categoryScores = scores(overrides);
  const categories = Object.fromEntries(
    MODERATION_CATEGORIES.map((category) => [category, (overrides[category] ?? 0.01) >= 0.5]),
  );
  return JSON.stringify({
    id: 'modr-test',
    model: 'omni-moderation-latest',
    results: [{ flagged: true, categories, category_scores: categoryScores }],
  });
}

function client(
  baseUrl: string,
  overrides: Partial<ConstructorParameters<typeof ModerationClient>[0]> = {},
) {
  return new ModerationClient({
    apiKey: 'sk-test-key',
    baseUrl,
    model: 'omni-moderation-latest',
    timeoutMs: 1_000,
    maxInflight: 8,
    proxyUrl: '',
    thresholds: DEFAULT_MODERATION_THRESHOLDS,
    ...overrides,
  });
}

describe('evaluateModerationResult — 13 categories', () => {
  it.each(MODERATION_CATEGORIES)('flags %s above its threshold', (category) => {
    const verdict = evaluateModerationResult(
      JSON.parse(responseBody({ [category]: 0.99 })),
      DEFAULT_MODERATION_THRESHOLDS,
    );
    expect(verdict).toEqual({ hit: true, category });
  });

  it('threshold 0 disables that category', () => {
    const thresholds = { ...DEFAULT_MODERATION_THRESHOLDS, violence: 0 };
    const verdict = evaluateModerationResult(
      JSON.parse(responseBody({ violence: 0.99 })),
      thresholds,
    );
    expect(verdict).toEqual({ hit: false, category: undefined });
  });

  it('picks the highest score among categories over the threshold', () => {
    const verdict = evaluateModerationResult(
      JSON.parse(responseBody({ harassment: 0.6, hate: 0.9 })),
      DEFAULT_MODERATION_THRESHOLDS,
    );
    expect(verdict).toEqual({ hit: true, category: 'hate' });
  });

  it.each([
    ['no results', { results: [] }],
    ['two results', { results: [{ category_scores: scores() }, { category_scores: scores() }] }],
    ['missing category_scores', { results: [{}] }],
    ['missing one category', { results: [{ category_scores: { harassment: 0.1 } }] }],
    ['non-number score', { results: [{ category_scores: { ...scores(), hate: '0.9' } }] }],
    ['out-of-range score', { results: [{ category_scores: scores({ hate: 2 }) }] }],
  ])('malformed response: %s', (_name, body) => {
    expect(evaluateModerationResult(body, DEFAULT_MODERATION_THRESHOLDS)).toBeUndefined();
  });
});

describe('ModerationClient — request format and failures', () => {
  it('POSTs {model,input} to /v1/moderations with the bearer key and ignores env proxies', async () => {
    const requests: CapturedRequest[] = [];
    const baseUrl = await listen(async (req, res) => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: await readBody(req),
      });
      res.setHeader('content-type', 'application/json');
      res.end(responseBody());
    });
    const previousHttpProxy = process.env.HTTP_PROXY;
    const previousHttpsProxy = process.env.HTTPS_PROXY;
    process.env.HTTP_PROXY = 'http://127.0.0.1:1';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
    try {
      const result = await client(baseUrl).moderate('hello world');
      expect(result).toEqual({ kind: 'ok', hit: false, category: undefined });
    } finally {
      if (previousHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = previousHttpProxy;
      if (previousHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = previousHttpsProxy;
    }
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url).toBe('/v1/moderations');
    expect(requests[0].headers.authorization).toBe('Bearer sk-test-key');
    expect(requests[0].headers['content-type']).toContain('application/json');
    expect(JSON.parse(requests[0].body)).toEqual({
      model: 'omni-moderation-latest',
      input: 'hello world',
    });
  });

  it('reports http_status without leaking the response body', async () => {
    const baseUrl = await listen(async (req, res) => {
      await readBody(req);
      res.statusCode = 401;
      res.end('{"error":{"message":"invalid key sk-test-key"}}');
    });
    const result = await client(baseUrl, { apiKey: 'sk-test-key' }).moderate('hi');
    expect(result).toEqual({ kind: 'error', reason: 'http_status', status: 401 });
    expect(JSON.stringify(result)).not.toContain('sk-test-key');
  });

  it('reports malformed_response for a wrong shape', async () => {
    const baseUrl = await listen(async (req, res) => {
      await readBody(req);
      res.setHeader('content-type', 'application/json');
      res.end('{"results":[{}]}');
    });
    await expect(client(baseUrl).moderate('hi')).resolves.toEqual({
      kind: 'error',
      reason: 'malformed_response',
      status: 200,
    });
  });

  it('reports no_key without making a request', async () => {
    const baseUrl = await listen((_req, res) => res.end(responseBody()));
    await expect(client(baseUrl, { apiKey: '' }).moderate('hi')).resolves.toEqual({
      kind: 'error',
      reason: 'no_key',
      status: undefined,
    });
  });

  it('reports timeout when the API does not answer in time', async () => {
    const baseUrl = await listen(async (req, res) => {
      await readBody(req);
      setTimeout(() => {
        res.setHeader('content-type', 'application/json');
        res.end(responseBody());
      }, 200);
    });
    await expect(client(baseUrl, { timeoutMs: 50 }).moderate('hi')).resolves.toEqual({
      kind: 'error',
      reason: 'timeout',
      status: undefined,
    });
  });

  it('reports network for an unreachable endpoint', async () => {
    await expect(client('http://127.0.0.1:1', { timeoutMs: 500 }).moderate('hi')).resolves.toEqual({
      kind: 'error',
      reason: 'network',
      status: undefined,
    });
  });

  it('reports inflight_full instead of queueing when API_MAX_INFLIGHT is reached', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sawFirst!: () => void;
    const firstSeen = new Promise<void>((resolve) => {
      sawFirst = resolve;
    });
    const baseUrl = await listen(async (req, res) => {
      await readBody(req);
      sawFirst();
      await gate;
      res.setHeader('content-type', 'application/json');
      res.end(responseBody());
    });
    const moderation = client(baseUrl, { maxInflight: 1 });
    const first = moderation.moderate('one');
    await firstSeen;
    const second = await moderation.moderate('two');
    expect(second).toEqual({ kind: 'error', reason: 'inflight_full', status: undefined });
    release();
    await expect(first).resolves.toMatchObject({ kind: 'ok' });
    expect(moderation.inflight).toBe(0);
  });
});
