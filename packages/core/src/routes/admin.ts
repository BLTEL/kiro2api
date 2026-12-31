/**
 * Admin panel for the account pool: `GET /admin` serves the page, and
 * `/admin/api/*` is the JSON API it calls, guarded by the admin key
 * (`x-api-key` or `Authorization: Bearer`). The page itself is public; it
 * holds no data until the browser supplies the key.
 */

import axios from 'axios';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { MODELS } from '../claude/models-catalog.js';
import { egressHttp, egressIds, markEgressUp } from '../kiro/egress.js';
import {
  type AccountPool,
  type AccountView,
  CredentialRefusedError,
} from '../pool/account-pool.js';
import type { DeviceLoginManager } from '../pool/device-login.js';
import { type EgressRegistry, NotFoundError } from '../pool/egress-registry.js';
import { parseImport } from '../pool/import-credentials.js';
import type { RequestLogFilter, RequestLogStore } from '../request-log/store.js';
import { createApiKeyAuthHook } from '../shared/auth-hook.js';
import { ADMIN_PAGE_HTML } from './admin-page.js';

export interface AdminRouteDeps {
  adminKey: string;
  /** Client API key, shown on the page so clients (e.g. New API) can be configured. */
  apiKey: string;
  pool: AccountPool;
  logins: DeviceLoginManager;
  egress: EgressRegistry;
  /** Absent when the request log is off (`KIRO2CLAUDE_REQUEST_LOG_DAYS=0` or the file could not be opened). */
  requestLog?: RequestLogStore;
}

type LogQuery = {
  Querystring: {
    since?: string;
    until?: string;
    account?: string;
    model?: string;
    status?: string;
    q?: string;
    limit?: string;
    offset?: string;
  };
};

function intParam(v: string | undefined, fallback: number, min: number, max: number): number {
  const n = v === undefined || v === '' ? Number.NaN : Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : fallback;
}

function logFilter(q: LogQuery['Querystring']): RequestLogFilter {
  const time = (v: string | undefined) => {
    const n = v === undefined || v === '' ? Number.NaN : Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    since: time(q.since),
    until: time(q.until),
    accountId: q.account || undefined,
    model: q.model || undefined,
    status: q.status === 'ok' || q.status === 'error' ? q.status : undefined,
    q: q.q?.trim() ? q.q.trim().slice(0, 200) : undefined,
  };
}

type IdParams = { Params: { id: string } };

/** Public "what is my IP" endpoint the egress test asks through each exit. */
const EGRESS_PROBE_URL = 'https://api.ipify.org?format=json';
const EGRESS_PROBE_TIMEOUT_MS = 10_000;

interface EgressProbe {
  id: string;
  ok: boolean;
  ip?: string;
  ms?: number;
  error?: string;
}

async function probeEgress(id: string): Promise<EgressProbe> {
  const start = Date.now();
  try {
    const r = await axios.get<{ ip?: string }>(EGRESS_PROBE_URL, {
      timeout: EGRESS_PROBE_TIMEOUT_MS,
      validateStatus: () => true,
      ...egressHttp(id),
    });
    const ms = Date.now() - start;
    if (r.status !== 200 || typeof r.data?.ip !== 'string') {
      return { id, ok: false, ms, error: `HTTP ${r.status}` };
    }
    markEgressUp(id);
    return { id, ok: true, ip: r.data.ip, ms };
  } catch (e) {
    return {
      id,
      ok: false,
      ms: Date.now() - start,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

const DAY_MS = 86_400_000;

/**
 * The pool's credit picture for `/status`: per account our count this period against the
 * upstream one (`auditCredits` in account-pool.ts), and how long the credits left last at
 * the last 24 hours' rate (request log). `used24h` / `hoursLeft` are left out when unknown:
 * no request log, or no credits used in 24 hours (no rate to divide by). `meteringLost` =
 * requests this period whose billing the gateway could not record; they inflate the gap. Left
 * out without a request log or before the account's period started.
 */
function creditStatus(accounts: AccountView[], left: number, log: RequestLogStore | undefined) {
  const used24h = log?.creditsSince(Date.now() - DAY_MS);
  const hoursLeft = used24h !== undefined && used24h > 0 ? left / (used24h / 24) : undefined;
  return {
    left,
    used24h,
    hoursLeft,
    usedElsewhere: accounts.filter((a) => a.audit.usedElsewhere).length,
    accounts: accounts.map((a) => {
      const since = Date.parse(a.audit.periodStartedAt ?? '');
      return {
        id: a.id,
        name: a.name,
        periodCredits: a.audit.periodCredits,
        upstreamUsed: a.audit.lastCheck?.upstream,
        baseline: a.audit.baseline,
        gap: a.audit.lastCheck?.gap,
        strikes: a.audit.strikes,
        usedElsewhere: a.audit.usedElsewhere,
        meteringLost:
          log && Number.isFinite(since) ? log.meteringLostSince(a.id, since) : undefined,
      };
    }),
  };
}

function fail(reply: FastifyReply, status: number, error: unknown): FastifyReply {
  return reply
    .status(status)
    .send({ error: error instanceof Error ? error.message : String(error) });
}

function optString(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw new Error(`${field} must be a string`);
  return v;
}

export async function registerAdminRoutes(
  app: FastifyInstance,
  deps: AdminRouteDeps,
): Promise<void> {
  const { pool, logins, egress } = deps;

  app.get('/', async (_request, reply) => {
    reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-frame-options', 'DENY')
      .header('referrer-policy', 'no-referrer');
    return ADMIN_PAGE_HTML;
  });

  await app.register(
    async (api) => {
      // onRequest:读请求体(如导入账号的大段 JSON)之前就鉴权。
      api.addHook('onRequest', createApiKeyAuthHook(deps.adminKey));
      api.addHook('onSend', async (_request, reply, payload) => {
        reply.header('cache-control', 'no-store');
        return payload;
      });

      api.get('/status', async () => {
        const accounts = pool.list();
        const count = (s: string) => accounts.filter((a) => a.status === s).length;
        return {
          accounts: accounts.length,
          ok: count('ok'),
          cooling: count('cooling'),
          disabled: count('disabled'),
          quota: pool.aggregateQuota(),
          credit: creditStatus(accounts, pool.creditsLeft(), deps.requestLog),
        };
      });

      api.get('/connection', async () => ({
        apiKey: deps.apiKey,
        models: MODELS.map((m) => m.id),
        requestLog: deps.requestLog !== undefined,
      }));

      api.get<LogQuery>('/logs', async (request, reply) => {
        if (!deps.requestLog) return fail(reply, 404, 'request log is disabled');
        const q = request.query ?? {};
        const limit = intParam(q.limit, 50, 1, 200);
        const offset = intParam(q.offset, 0, 0, Number.MAX_SAFE_INTEGER);
        return deps.requestLog.list(logFilter(q), limit, offset);
      });

      api.get<LogQuery>('/logs/summary', async (request, reply) => {
        if (!deps.requestLog) return fail(reply, 404, 'request log is disabled');
        return deps.requestLog.summary(logFilter(request.query ?? {}));
      });

      api.get<LogQuery & { Querystring: { bucket?: string; tz?: string } }>(
        '/logs/series',
        async (request, reply) => {
          if (!deps.requestLog) return fail(reply, 404, 'request log is disabled');
          const q = request.query ?? {};
          const bucket = q.bucket === 'day' ? 86_400_000 : q.bucket === '5m' ? 300_000 : 3_600_000;
          // Minutes east of UTC, as the browser's -getTimezoneOffset().
          const tzMinutes = intParam(q.tz, 0, -14 * 60, 14 * 60);
          return {
            bucketMs: bucket,
            buckets: deps.requestLog.series(logFilter(q), bucket, tzMinutes * 60_000),
          };
        },
      );

      api.get<LogQuery>('/logs/accounts', async (request, reply) => {
        if (!deps.requestLog) return fail(reply, 404, 'request log is disabled');
        return { accounts: deps.requestLog.byAccount(logFilter(request.query ?? {})) };
      });

      api.get('/logs/facets', async (_request, reply) => {
        if (!deps.requestLog) return fail(reply, 404, 'request log is disabled');
        return deps.requestLog.facets();
      });

      api.get('/accounts', async () => ({ accounts: pool.list() }));

      // POST so the response (plain-text credentials) is never a cacheable GET.
      api.post<{ Body: { ids?: unknown } }>('/accounts/export', async (request, reply) => {
        const ids = request.body?.ids;
        if (ids !== undefined && !(Array.isArray(ids) && ids.every((x) => typeof x === 'string'))) {
          return fail(reply, 400, 'ids must be an array of account ids');
        }
        const accounts = pool.exportAccounts(ids);
        if (ids && accounts.length === 0) return fail(reply, 404, 'account not found');
        request.log.info({ msg: 'accounts exported', count: accounts.length });
        return { exportedAt: new Date().toISOString(), accounts };
      });

      api.post<{ Body: { text?: unknown; name?: unknown } }>(
        '/accounts/import',
        async (request, reply) => {
          let parsed: ReturnType<typeof parseImport>;
          try {
            const text = optString(request.body?.text, 'text');
            if (!text) return fail(reply, 400, 'text is required');
            parsed = parseImport(text, optString(request.body?.name, 'name'));
          } catch (e) {
            return fail(reply, 400, e);
          }
          // `results`: accounts added (verified or not); `duplicates`: refused, already in the pool.
          const results = [];
          const duplicates: { id: string; name: string }[] = [];
          for (const account of parsed.accounts) {
            const result = await pool.addAccount(account);
            if (result.duplicate) {
              duplicates.push({ id: result.id, name: pool.nameOf(result.id) ?? result.id });
            } else {
              results.push(result);
            }
          }
          if (results.length === 0 && duplicates.length === 0) {
            return fail(reply, 400, parsed.errors.join('; '));
          }
          return { results, duplicates, errors: parsed.errors };
        },
      );

      // Add an account that authenticates with a Kiro API key. The key is its own bearer, so
      // there is nothing to log in to: `addAccount` proves it by querying the quota with it.
      // The key never comes back in the response.
      api.post<{ Body: { key?: unknown; name?: unknown; region?: unknown } }>(
        '/accounts/api-key',
        async (request, reply) => {
          let key: string | undefined;
          let name: string | undefined;
          let region: string | undefined;
          try {
            key = optString(request.body?.key, 'key')?.trim();
            name = optString(request.body?.name, 'name');
            region = optString(request.body?.region, 'region');
          } catch (e) {
            return fail(reply, 400, e);
          }
          if (!key) return fail(reply, 400, 'key is required');
          const result = await pool.addAccount({
            name,
            source: 'api-key',
            credentials: { authMethod: 'api-key', kiroApiKey: key, region },
          });
          if (result.duplicate) {
            return fail(reply, 400, `${result.error} (account ${result.id})`);
          }
          return { id: result.id, verified: result.verified, error: result.error };
        },
      );

      api.patch<IdParams & { Body: { name?: unknown; enabled?: unknown; egress?: unknown } }>(
        '/accounts/:id',
        async (request, reply) => {
          const { name, enabled, egress } = request.body ?? {};
          if (enabled !== undefined && typeof enabled !== 'boolean') {
            return fail(reply, 400, 'enabled must be a boolean');
          }
          let patchName: string | undefined;
          let patchEgress: string | undefined;
          let found: boolean;
          try {
            patchName = optString(name, 'name');
            patchEgress = optString(egress, 'egress');
            found = pool.update(request.params.id, {
              name: patchName,
              enabled,
              egress: patchEgress,
            });
          } catch (e) {
            return fail(reply, 400, e);
          }
          if (!found) {
            return fail(reply, 404, 'account not found');
          }
          // A disabled account is skipped by the startup and periodic model queries.
          if (enabled === true) void pool.refreshModels(request.params.id).catch(() => undefined);
          return { ok: true };
        },
      );

      api.delete<IdParams>('/accounts/:id', async (request, reply) => {
        if (!pool.has(request.params.id)) return fail(reply, 404, 'account not found');
        if (!pool.remove(request.params.id)) {
          return fail(reply, 400, 'the kiro-cli account comes from SQLite; disable it instead');
        }
        return { ok: true };
      });

      // Log an existing account in again: same device-code flow, but the finished credential
      // replaces this account's own instead of adding a second account.
      api.post<IdParams & { Body: { startUrl?: unknown; region?: unknown } }>(
        '/accounts/:id/relogin',
        async (request, reply) => {
          if (!pool.has(request.params.id)) return fail(reply, 404, 'account not found');
          try {
            const body = request.body ?? {};
            return await logins.start({
              startUrl: optString(body.startUrl, 'startUrl'),
              region: optString(body.region, 'region'),
              targetId: request.params.id,
            });
          } catch (e) {
            return fail(reply, 400, e);
          }
        },
      );

      // Paste a credential onto an existing account. Verified before anything is written; a
      // refused one (another person's account, a token another account holds) is a 400 and
      // leaves the old credential untouched, an upstream failure a 502.
      api.put<IdParams & { Body: { text?: unknown } }>(
        '/accounts/:id/credentials',
        async (request, reply) => {
          if (!pool.has(request.params.id)) return fail(reply, 404, 'account not found');
          let parsed: ReturnType<typeof parseImport>;
          try {
            const text = optString(request.body?.text, 'text');
            if (!text) return fail(reply, 400, 'text is required');
            parsed = parseImport(text);
          } catch (e) {
            return fail(reply, 400, e);
          }
          const [account, ...rest] = parsed.accounts;
          if (!account) return fail(reply, 400, parsed.errors.join('; ') || 'no credential found');
          if (rest.length > 0) {
            return fail(reply, 400, 'the pasted text holds several credentials; paste one');
          }
          try {
            const { email } = await pool.replaceCredentials(request.params.id, {
              credentials: account.credentials,
              source: account.source,
              startUrl: account.startUrl,
            });
            return { ok: true, email, errors: parsed.errors };
          } catch (e) {
            return fail(reply, e instanceof CredentialRefusedError ? 400 : 502, e);
          }
        },
      );

      api.post<IdParams>('/accounts/:id/quota', async (request, reply) => {
        if (!pool.has(request.params.id)) return fail(reply, 404, 'account not found');
        try {
          return { quota: await pool.refreshAccount(request.params.id) };
        } catch (e) {
          return fail(reply, 502, e);
        }
      });

      api.post('/accounts/quota', async () => {
        const results = await Promise.all(
          pool.list().map(async (a) => {
            try {
              await pool.refreshAccount(a.id);
              return { id: a.id, ok: true };
            } catch (e) {
              return { id: a.id, ok: false, error: e instanceof Error ? e.message : String(e) };
            }
          }),
        );
        return { results };
      });

      api.get('/egress', async () => {
        const counts = new Map(pool.egressOverview().map((e) => [e.id, e]));
        return {
          egress: egress.list().map((e) => {
            const c = counts.get(e.id);
            return {
              ...e,
              enabled: c?.enabled ?? 0,
              total: c?.total ?? 0,
              downUntil: c?.downUntil,
            };
          }),
        };
      });

      api.post<{ Body: { name?: unknown; link?: unknown } }>('/egress', async (request, reply) => {
        const { name, link } = request.body ?? {};
        if (typeof name !== 'string' || typeof link !== 'string') {
          return fail(reply, 400, '要填名称和链接');
        }
        try {
          return { egress: await egress.add(name, link) };
        } catch (e) {
          return fail(reply, 400, e);
        }
      });

      api.patch<IdParams & { Body: { name?: unknown; link?: unknown } }>(
        '/egress/:id',
        async (request, reply) => {
          const { name, link } = request.body ?? {};
          if (
            (name !== undefined && typeof name !== 'string') ||
            (link !== undefined && typeof link !== 'string')
          ) {
            return fail(reply, 400, 'name / link must be strings');
          }
          try {
            return {
              egress: await egress.update(request.params.id, {
                name,
                link: link?.trim() ? link : undefined,
              }),
            };
          } catch (e) {
            return fail(reply, e instanceof NotFoundError ? 404 : 400, e);
          }
        },
      );

      api.delete<IdParams>('/egress/:id', async (request, reply) => {
        try {
          await egress.remove(request.params.id);
        } catch (e) {
          return fail(reply, e instanceof NotFoundError ? 404 : 400, e);
        }
        return { ok: true, moved: pool.releaseEgress(request.params.id) };
      });

      api.post('/egress/balance', async () => pool.balanceEgress());

      api.post('/egress/test', async () => ({
        results: await Promise.all(egressIds().map((id) => probeEgress(id))),
      }));

      api.post<{ Body: { startUrl?: unknown; region?: unknown; name?: unknown } }>(
        '/login/start',
        async (request, reply) => {
          try {
            const body = request.body ?? {};
            return await logins.start({
              startUrl: optString(body.startUrl, 'startUrl'),
              region: optString(body.region, 'region'),
              name: optString(body.name, 'name'),
            });
          } catch (e) {
            return fail(reply, 400, e);
          }
        },
      );

      api.get<IdParams>('/login/:id', async (request, reply) => {
        const session = logins.get(request.params.id);
        return session ?? fail(reply, 404, 'login session not found');
      });

      api.delete<IdParams>('/login/:id', async (request, reply) => {
        return logins.cancel(request.params.id)
          ? { ok: true }
          : fail(reply, 404, 'login session not found');
      });
    },
    { prefix: '/api' },
  );
}
