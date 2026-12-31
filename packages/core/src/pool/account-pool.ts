/**
 * Account pool: several Kiro accounts behind one gateway.
 *
 * Each account is a `SingleTokenManager` (same lazy refresh and refresh-lock
 * behaviour as single-credential mode) whose refreshed credential is written
 * to the JSON `AccountStore`. An optional kiro-cli SQLite credential joins the
 * pool as one more account and keeps writing back to SQLite.
 *
 * ## Rule: throttles wait, only account faults switch
 *
 * A 429 (per-user rate, `INSUFFICIENT_MODEL_CAPACITY`) or a 5xx capacity answer
 * is a throttle, not a broken account. Switching accounts on it buys nothing —
 * on 11-02/11-03 the second account refused the same model within a second —
 * and costs the conversation its per-account prompt cache. So a throttle puts a
 * short back-off **hold** on the account (or on that model on the account) and
 * the request waits it out and retries on the **same** account. Only quota
 * exhausted, a rejected credential or a failed refresh moves a conversation.
 *
 * ## Selection
 *
 * 1. Stickiness: a conversation (`affinityKey` = Kiro `conversationId`) stays on
 *    the account that served it first, also while that account is on hold.
 *    Subagents have their own conversationId, so each subagent sticks to one
 *    account of its own instead of hopping per turn.
 * 2. A subagent seen for the first time starts on its root conversation's account
 *    (`rootKey`) when that has fewer than `poolMaxInflight` (default 4) requests
 *    in flight and is not on hold; otherwise it is placed like a new conversation.
 * 3. A new conversation goes to the account whose upstream cache holds the longest
 *    prefix of its prompt (`promptShape`, beyond the tool list), if that account has
 *    room and no hold — a full or held one is not waited for. This keeps a client that
 *    sends no session id, and so gets a random conversationId every turn, on the
 *    account that has its prompt cached. Such a pick does not bind the conversation:
 *    sessions that only share an opening message would otherwise all stick to one
 *    account and all wait whenever it is throttled. While the cache lives, the next
 *    turn finds the same account again by content. GPT is never placed this way (its
 *    cache is per conversationId).
 * 4. Otherwise to an account with no hold, fewest requests in flight, ties broken by
 *    least recently picked. If every account is on hold it takes the one that frees
 *    up first and waits.
 * 5. Disabled / hard-cooling accounts (quota, credential), accounts the executor
 *    excluded, and accounts whose plan lacks the model (ListAvailableModels) are
 *    skipped. If no enabled account offers the model: `model_unavailable`, nothing
 *    is sent upstream.
 *
 * Each pick is labelled (`PoolPick`, in the request log): which of these rules chose
 * the account.
 *
 * In-flight counting needs a request context: the lease lives on it and is
 * released when the HTTP response closes (index.ts), so a stream counts until
 * its last byte. Calls outside a request (startup, tests) are not counted.
 *
 * ## Holds (throttles)
 *
 * Upstream `Retry-After` when given, else 2 s → 4 s → 8 s → capped at
 * `poolBackoffMaxS` (default 15), each with ±25 % jitter so waiting requests do
 * not wake together and hit the upstream in a burst. Every request for that
 * account/model waits for the same hold. A success resets the step.
 *
 * A request waits at most `poolThrottleWaitMs` (default 45 s) in total, before
 * any byte goes downstream; past that it answers 429 with a Retry-After of the
 * remaining hold.
 *
 * ## Hard cooldowns (account faults)
 *
 * Unauthorized 10 min; token refresh failure 5 min. A refresh token the OIDC
 * service rejects as invalid disables the account until it logs in again.
 *
 * ## Quota used up: auto-disable, auto re-enable
 *
 * An account is used up when the monthly plan and every active extra grant are.
 * The upstream quota query is the judge: when it says so, the account is
 * disabled with `autoEnableAt` = the upstream reset (`nextDateReset`), persisted.
 * Billed credits since the last query (`sinceCheck`) only trigger such a query
 * once they push the estimate over the limit (one in flight per account). A
 * request rejected as quota exhausted disables at once (last known reset, else
 * progressive 5 -> 10 -> 15 min back-off) and queries for the real reset time.
 * Within 3 min before `autoEnableAt` the sweep pre-warms the token; at
 * `autoEnableAt` it queries upstream quota FIRST while keeping the account
 * disabled, and only re-enables once upstream confirms available credits (if
 * still used up or the query fails, it keeps the account disabled and retries
 * in 5 -> 10 -> 15 min). Accounts disabled by hand have no `autoEnableAt` and
 * are never turned on by the pool; enabling or disabling by hand clears it.
 *
 * ## Credit audit: used somewhere else?
 *
 * Next to the upstream quota the pool keeps its own count of the credits billed per account
 * in the current upstream period, and compares the two after every successful quota query
 * (`auditCredits`). A gap the upstream reports beyond what this pool billed, three queries in
 * a row at least 10 minutes apart, marks the account as used elsewhere. The mark is shown on the admin page only; it
 * never disables an account or changes selection.
 */

import type { LoadedCredentials } from '../kiro/credentials-loader.js';
import {
  DIRECT_EGRESS,
  type EgressHttp,
  egressDownUntil,
  egressIds,
  egressOf,
  egressUsable,
  isKnownEgress,
} from '../kiro/egress.js';
import { apiKeyOf, type KiroCredentials } from '../kiro/model/credentials.js';
import type { UsageBreakdown, UsageLimitsResponse } from '../kiro/model/usage-limits.js';
import { cachedPrefixTokens, type PromptShape } from '../kiro/prompt-cache.js';
import { ProviderError } from '../kiro/provider-error.js';
import { reloadFromSqlite, type SqliteCredentialSource } from '../kiro/sqlite-credentials.js';
import {
  type CredentialPersistence,
  RefreshTokenInvalidError,
  SingleTokenManager,
  sqlitePersistence,
} from '../kiro/token-manager.js';
import type {
  AccountOutcome,
  AcquireOptions,
  CallContext,
  TokenSource,
} from '../kiro/token-source.js';
import type { Config } from '../model/config.js';
import { constantTimeEq } from '../shared/auth.js';
import { getLogger } from '../shared/logger.js';
import { getRequestContext, type RequestContext } from '../shared/request-context.js';
import {
  noteAccountAttempt,
  noteRouting,
  noteThrottleWait,
  type PoolPick,
} from '../shared/request-log.js';
import {
  type AccountSource,
  type AccountStore,
  type CreditAudit,
  type ExtraQuota,
  emptyAudit,
  emptyStats,
  newAccountId,
  type StoredAccount,
} from './account-store.js';
import { resolveImportedProfile, socialProfile } from './profiles.js';

/**
 * Active bonus / free-trial credits of a usage breakdown, summed. Upstream timestamps are
 * seconds. Grants that are not ACTIVE or already expired are left out.
 */
export function extraQuotaOf(
  b: UsageBreakdown | undefined,
  now = Date.now(),
): ExtraQuota | undefined {
  if (!b) return undefined;
  type Grant = { limit: number; current: number; expiresAt?: number; status?: string };
  const grants: Grant[] = (b.bonuses ?? []).map((x) => ({
    limit: x.usageLimit,
    current: x.currentUsage,
    expiresAt: x.expiresAt,
    status: x.status,
  }));
  const t = b.freeTrialInfo;
  if (t) {
    grants.push({
      limit: t.usageLimitWithPrecision ?? t.usageLimit,
      current: t.currentUsageWithPrecision ?? t.currentUsage,
      expiresAt: t.freeTrialExpiry,
      status: t.freeTrialStatus,
    });
  }
  let limit = 0;
  let current = 0;
  let earliest: number | undefined;
  for (const g of grants) {
    if (g.status !== undefined && g.status !== 'ACTIVE') continue;
    if (g.expiresAt !== undefined && g.expiresAt * 1000 <= now) continue;
    if (!(g.limit > 0)) continue;
    limit += g.limit;
    current += Number.isFinite(g.current) ? g.current : 0;
    if (g.expiresAt !== undefined && (earliest === undefined || g.expiresAt < earliest))
      earliest = g.expiresAt;
  }
  if (limit <= 0) return undefined;
  return {
    limit,
    current,
    ...(earliest !== undefined ? { expiresAt: new Date(earliest * 1000).toISOString() } : {}),
  };
}

/** Credits left on the active extra grants of a snapshot (0 when none or expired). */
function extraLeft(q: NonNullable<StoredAccount['quota']>, now: number): number {
  const x = q.extra;
  if (!x || (x.expiresAt && Date.parse(x.expiresAt) <= now)) return 0;
  return Math.max(0, x.limit - x.current);
}

/** True when the upstream snapshot says neither the monthly plan nor any active extra grant has credits left. */
function quotaExhausted(q: StoredAccount['quota'], now = Date.now()): boolean {
  if (!q || !(q.limit > 0) || q.current < q.limit) return false;
  return extraLeft(q, now) <= 0;
}

/**
 * Estimate only: the snapshot plus the credits billed since it reach the plan plus the
 * remaining extra. Never disables by itself; it triggers an upstream quota query.
 */
function quotaEstimateExhausted(q: StoredAccount['quota'], now = Date.now()): boolean {
  if (!q || !(q.limit > 0)) return false;
  return q.current + (q.sinceCheck ?? 0) >= q.limit + extraLeft(q, now);
}

const QUOTA_DISABLED_REASON = 'quota used up (monthly plan and extra credits)';

const AUDIT = {
  /** A gap counts when it reaches the larger of these: credits, or a share of our own count. */
  minGap: 30,
  gapShare: 0.1,
  /** Quota queries in a row with such a gap before the account is marked. */
  strikes: 3,
  /** Least time between two counted strikes. */
  strikeGapMs: 10 * 60_000,
};

/**
 * Compare our credit count with a fresh upstream quota snapshot; returns whether the
 * used-elsewhere mark was set or cleared by this query. `credits` is the account's lifetime
 * `stats.credits` now.
 *
 * gap = upstream used − our count this period − baseline (upstream usage already there when
 * counting started). Upstream used = monthly plan usage + active extra grants' usage, since a
 * request may be billed to either. Our count = `stats.credits` − its value when counting
 * started. A query is over the line when gap ≥ max(30, 10 % of our count); 3 in a row set the
 * mark, one under the line clears it.
 *
 * Two counted strikes are at least 10 minutes apart: an over-the-line query sooner than that
 * after the last counted one only updates `lastCheck`. Otherwise a burst of queries ("refresh
 * all" clicked twice, or one next to a background check) reaches 3 within seconds, and a gap
 * that is only requests still in flight gets marked. Clearing has no such wait: a wrong clear
 * only delays a mark (which is display only), a wrong mark sends someone after an account, and
 * a query under the line is real evidence the gap closed.
 *
 * A period is one upstream quota cycle, told apart by `quota.resetsAt` (upstream
 * `nextDateReset`, which moves to the next reset when the cycle rolls over). On the first
 * query, when the reset time changes, or when the upstream usage falls below the baseline,
 * counting restarts: the baseline becomes the upstream usage now and our count starts from 0.
 * Credits billed between the rollover and that query are then in the baseline, so a rollover
 * is never taken for use elsewhere. Usage below the baseline can only mean the count started
 * over: a rollover the upstream gave no reset time for, or extra credits that expired or are
 * no longer active and took their usage out of the total. Kept counting, the gap would stay
 * negative and hide use elsewhere for the rest of the period.
 */
export function auditCredits(
  audit: CreditAudit,
  quota: NonNullable<StoredAccount['quota']>,
  credits: number,
  now: number,
): 'marked' | 'cleared' | undefined {
  const upstream = quota.current + (quota.extra?.current ?? 0);
  const at = new Date(now).toISOString();
  const period = audit.period;
  if (!period || period.resetsAt !== quota.resetsAt || upstream < period.baseline) {
    const wasMarked = audit.usedElsewhere;
    audit.period = {
      baseline: upstream,
      creditsAtStart: credits,
      ...(quota.resetsAt !== undefined ? { resetsAt: quota.resetsAt } : {}),
      startedAt: at,
    };
    audit.lastCheck = { upstream, ours: 0, gap: 0, at };
    audit.strikes = 0;
    audit.lastStrikeAt = undefined;
    audit.usedElsewhere = false;
    return wasMarked ? 'cleared' : undefined;
  }
  const ours = credits - period.creditsAtStart;
  const gap = upstream - ours - period.baseline;
  audit.lastCheck = { upstream, ours, gap, at };
  if (gap >= Math.max(AUDIT.minGap, ours * AUDIT.gapShare)) {
    const last = Date.parse(audit.lastStrikeAt ?? '');
    if (audit.strikes > 0 && now - last < AUDIT.strikeGapMs) return undefined;
    audit.strikes++;
    audit.lastStrikeAt = at;
    if (audit.strikes < AUDIT.strikes || audit.usedElsewhere) return undefined;
    audit.usedElsewhere = true;
    return 'marked';
  }
  audit.strikes = 0;
  audit.lastStrikeAt = undefined;
  if (!audit.usedElsewhere) return undefined;
  audit.usedElsewhere = false;
  return 'cleared';
}

/** The credit audit as the admin page and `/admin/api/status` show it. */
export interface AuditView {
  /** Our count this period: `stats.credits` since counting started (0 before it started). */
  periodCredits: number;
  baseline?: number;
  periodResetsAt?: string;
  periodStartedAt?: string;
  lastCheck?: CreditAudit['lastCheck'];
  strikes: number;
  usedElsewhere: boolean;
}

function auditView(account: StoredAccount): AuditView {
  const audit = account.audit ?? emptyAudit();
  const period = audit.period;
  return {
    periodCredits: period ? account.stats.credits - period.creditsAtStart : 0,
    baseline: period?.baseline,
    periodResetsAt: period?.resetsAt,
    periodStartedAt: period?.startedAt,
    lastCheck: audit.lastCheck,
    strikes: audit.strikes,
    usedElsewhere: audit.usedElsewhere,
  };
}

const KIRO_CLI_ACCOUNT_ID = 'kiro-cli';
const AFFINITY_TTL_MS = 6 * 3_600_000;
const AFFINITY_MAX = 10_000;
const QUOTA = {
  /** Progressive back-off when auto-disabled without a future reset time (5 -> 10 -> 15 min). */
  retryStepsMs: [5 * 60_000, 10 * 60_000, 15 * 60_000] as const,
  /** Pre-warm the token this long before `autoEnableAt` so post-reset probes/requests use a hot token. */
  prewarmMs: 3 * 60_000,
  /** Least gap between two estimate-triggered quota queries of one account. */
  estimateGapMs: 30_000,
  sweepMs: 60_000,
};
const COOLDOWN = {
  unauthorizedMs: 10 * 60_000,
  refreshFailedMs: 5 * 60_000,
};
const BACKOFF = {
  /** First back-off step after a throttle without Retry-After; doubles per consecutive throttle. */
  baseMs: 2_000,
  defaultMaxS: 15,
  /** Hard cap, also for an upstream Retry-After. */
  retryAfterMaxMs: 3_600_000,
  /** ± fraction of random jitter on each step. */
  jitter: 0.25,
};
const DEFAULT_MAX_INFLIGHT = 4;
const DEFAULT_THROTTLE_WAIT_MS = 45_000;
/** Slack added to a wait so the hold has really expired when we wake. */
const WAIT_SLACK_MS = 20;
/** Random extra per waiter, so requests waiting on one hold do not retry together. */
const WAITER_SPREAD_MS = 400;

/** A back-off hold after a throttle: requests wait for it, the account stays in rotation. */
interface Hold {
  until: number;
  /** Consecutive throttles; drives the back-off step, reset by a success. */
  strikes: number;
  reason?: string;
}

interface Slot {
  account: StoredAccount;
  manager: SingleTokenManager;
  quotaCheckFailed?: boolean;
  /** Hard cooldown (credential): the account is out of rotation until then. */
  cooldownUntil: number;
  cooldownReason?: string;
  lastPickedAt: number;
  /** Requests currently holding a lease on this account. */
  inflight: number;
  /** Account-wide hold after a per-user / credit-rate 429. */
  hold: Hold;
  /** Per-model holds after a capacity answer: upstream model id → hold. */
  modelHolds: Map<string, Hold>;
  /** Last estimate-triggered quota query (ms), to space them out. */
  estimateCheckAt: number;
  /** Consecutive quota-probe retries without a future reset time (drives 5 -> 10 -> 15 min steps). */
  quotaRetryStrikes: number;
  /** The `autoEnableAt` timestamp already pre-warmed, to avoid repeating before reset. */
  prewarmedFor?: string;
}

export interface ThrottleView {
  /** Upstream model id; absent = the whole account. */
  model?: string;
  until: string;
  reason?: string;
}

export interface AccountView {
  id: string;
  quotaCheckFailed?: boolean;
  name: string;
  enabled: boolean;
  source: AccountSource;
  createdAt: string;
  startUrl?: string;
  region?: string;
  email?: string;
  subscription?: string;
  quota?: StoredAccount['quota'];
  disabledReason?: string;
  /** Only for accounts the pool disabled because the quota ran out: when it turns them back on. */
  autoEnableAt?: string;
  status: 'ok' | 'cooling' | 'disabled';
  cooldownUntil?: string;
  cooldownReason?: string;
  /** Back-off holds after throttles (account-wide and per model); the account stays in rotation. */
  throttles?: ThrottleView[];
  /** Requests in flight on this account right now. */
  inflight: number;
  tokenExpiresAt?: string;
  hasRefreshToken: boolean;
  /** Upstream ids of the models the account's plan offers; absent until first queried. */
  models?: readonly string[];
  /** Network exit of the account (`direct` when never assigned). */
  egress: string;
  /** Set while the account's egress is out of rotation after a connection failure. */
  egressDownUntil?: string;
  stats: StoredAccount['stats'];
  /** Our credit count against the upstream one this period (see `auditCredits`). */
  audit: AuditView;
}

export interface NewAccount {
  name?: string;
  source: Exclude<AccountSource, 'kiro-cli'>;
  startUrl?: string;
  credentials: KiroCredentials;
  /** Egress chosen before the account existed (device login); absent = the least used one. */
  egress?: string;
}

/** A new credential for an account that already exists (`replaceCredentials`). */
export interface ReplacementCredentials {
  credentials: KiroCredentials;
  /** How the new credential was obtained; absent keeps the account's current source. */
  source?: Exclude<AccountSource, 'kiro-cli'>;
  /** Start URL of the new login; absent keeps the account's current one. */
  startUrl?: string;
}

/**
 * The new credential was refused before anything changed: it belongs to another person, to
 * another account in this pool, or the account cannot take one at all. A fault of the request,
 * not of the upstream, so the admin API answers 400 and the old credential is untouched.
 */
export class CredentialRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialRefusedError';
  }
}

/** One row of the egress overview on the admin page. */
export interface EgressView {
  id: string;
  /** Enabled accounts on this egress (what the even split balances). */
  enabled: number;
  /** All accounts on this egress, disabled ones included. */
  total: number;
  downUntil?: string;
}

export interface ExportedAccount {
  name: string;
  email?: string;
  subscription?: string;
  source: AccountSource;
  startUrl?: string;
  credentials: Omit<KiroCredentials, 'accessToken' | 'expiresAt'>;
}

function downIso(egress: string, now: number): string | undefined {
  const until = egressDownUntil(egress, now);
  return until > 0 ? new Date(until).toISOString() : undefined;
}

/** Name given to an account added without one, until its email is known. */
export function placeholderName(id: string): string {
  return `account-${id}`;
}

/** Whether the account may serve `model`; an account whose list is not known yet is not filtered. */
function offers(slot: Slot, model: string | undefined): boolean {
  const models = slot.account.models;
  return !model || !models || models.includes(model);
}

/** Until when requests for `model` on this account must wait (0 = no hold). */
function holdUntil(slot: Slot, model: string | undefined): number {
  const modelHold = model ? (slot.modelHolds.get(model)?.until ?? 0) : 0;
  return Math.max(slot.hold.until, modelHold);
}

/** Hard cooldown over, enabled, offers the model, not excluded. Holds do not count here. */
function inRotation(slot: Slot, model: string | undefined, skip: ReadonlySet<string>, now: number) {
  return (
    slot.account.enabled &&
    slot.cooldownUntil <= now &&
    !skip.has(slot.account.id) &&
    offers(slot, model) &&
    egressUsable(slot.account.egress, now)
  );
}

function newHold(): Hold {
  return { until: 0, strikes: 0 };
}

/** Next back-off step: Retry-After if the upstream gave one, else 2 s · 2^strikes (capped), jittered. */
function backoffMs(strikes: number, capS: number, retryAfterSeconds?: number): number {
  if (retryAfterSeconds !== undefined) {
    return Math.min(retryAfterSeconds * 1000, BACKOFF.retryAfterMaxMs);
  }
  const base = Math.min(BACKOFF.baseMs * 2 ** strikes, capS * 1000);
  const jitter = 1 + (Math.random() * 2 - 1) * BACKOFF.jitter;
  return Math.round(base * jitter);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Picked {
  slot: Slot;
  /** Which selection rule chose the account; meanings at `PoolPick`. */
  how: PoolPick;
  /**
   * What happens to the conversation's account binding: `pin` binds it to this account,
   * `keep` leaves it as it is (spill, retry on the same account, content pick without a home),
   * `drop` removes it (moved by content: the conversation has no account until a load pick).
   */
  bind: 'pin' | 'keep' | 'drop';
}

export class AccountPool implements TokenSource {
  readonly #config: Config;
  readonly #store: AccountStore;
  readonly #slots = new Map<string, Slot>();
  readonly #affinity = new Map<string, { id: string; at: number }>();
  readonly #renameListeners: ((id: string, from: string, to: string) => void)[] = [];
  /** Quota queries the pool started on its own, one per account. */
  readonly #quotaChecks = new Map<string, Promise<void>>();
  #sweepTimer: NodeJS.Timeout | undefined;
  /** kiro-cli's SQLite store; re-read for duplicate checks, kiro-cli may have refreshed the token. */
  readonly #kiroCliSource: SqliteCredentialSource | undefined;

  constructor(config: Config, store: AccountStore, kiroCli?: LoadedCredentials) {
    this.#config = config;
    this.#store = store;
    this.#kiroCliSource = kiroCli?.source;
    let renamed = false;
    for (const account of store.list()) {
      if (account.source === KIRO_CLI_ACCOUNT_ID) continue;
      if (account.email && account.name === placeholderName(account.id)) {
        account.name = account.email;
        renamed = true;
      }
      this.#slots.set(account.id, this.#makeSlot(account, this.#storePersistence(account.id)));
    }
    if (renamed) store.saveNow();
    if (kiroCli) this.#attachKiroCli(kiroCli);
  }

  /** Called after an account's display name changes (admin rename, or placeholder → email). */
  onRename(listener: (id: string, from: string, to: string) => void): void {
    this.#renameListeners.push(listener);
  }

  config(): Config {
    return this.#config;
  }

  failoverCapacity(model?: string): number {
    let n = 0;
    for (const s of this.#slots.values()) if (s.account.enabled && offers(s, model)) n++;
    return Math.max(n, 1);
  }

  throttleBudgetMs(): number {
    return this.#config.poolThrottleWaitMs ?? DEFAULT_THROTTLE_WAIT_MS;
  }

  holdRemainingMs(accountId: string, model?: string): number {
    const slot = this.#slots.get(accountId);
    return slot ? Math.max(0, holdUntil(slot, model) - Date.now()) : 0;
  }

  async acquireContext(opts: AcquireOptions = {}): Promise<CallContext> {
    const skip = new Set(opts.exclude ?? []);
    const deadline = opts.deadline ?? Date.now() + this.throttleBudgetMs();
    let waited = 0;
    let lastError: unknown;
    while (true) {
      const picked = this.#pick(opts, skip);
      if (!picked) {
        if (lastError) throw lastError;
        throw this.#noAccountError(skip, opts.model);
      }
      const { slot, how, bind } = picked;
      // On hold (throttled): wait here, on this account, before anything goes
      // downstream — unless the wait would run past the request's budget.
      const wait = holdUntil(slot, opts.model) - Date.now();
      if (wait > 0) {
        if (getRequestContext()?.closed || Date.now() + wait + WAIT_SLACK_MS > deadline) {
          getLogger().info({
            msg: 'pool throttle wait budget used up',
            account: slot.account.id,
            model: opts.model,
            waited_ms: waited,
            hold_ms: wait,
          });
          throw this.#throttledError(wait);
        }
        // Several requests can wait on one hold; a small per-waiter spread keeps
        // them from all hitting the upstream in the same millisecond.
        const ms = wait + WAIT_SLACK_MS + Math.floor(Math.random() * WAITER_SPREAD_MS);
        waited += ms;
        noteThrottleWait(ms);
        await sleep(ms);
        continue; // re-pick: an admin action may have changed the account meanwhile
      }
      try {
        const ctx = await slot.manager.acquireContext();
        slot.lastPickedAt = Date.now();
        if (opts.affinityKey && bind === 'pin')
          this.#setAffinity(opts.affinityKey, slot.account.id);
        if (opts.affinityKey && bind === 'drop') this.#affinity.delete(opts.affinityKey);
        const reqCtx = getRequestContext();
        if (reqCtx) {
          // A retry that lands on the account the request already has (throttle retry,
          // empty-stream retry) keeps the reason that account was chosen for.
          if (reqCtx.accountId !== slot.account.id || reqCtx.poolPick === undefined) {
            noteRouting({ poolPick: how });
          }
          reqCtx.accountId = slot.account.id;
          this.#lease(reqCtx, slot);
        }
        noteAccountAttempt(slot.account.id);
        if (waited > 0 || how === 'moved' || how === 'spilled') {
          const msg = {
            moved: 'pool conversation moved to another account',
            spilled: 'pool request spilled off its busy sticky account',
            sticky: 'pool wait succeeded',
            root: 'pool wait succeeded',
            content: 'pool wait succeeded',
            new: 'pool wait succeeded',
          }[how];
          getLogger().info({
            msg,
            account: slot.account.id,
            waited_ms: waited > 0 ? waited : undefined,
            inflight: slot.inflight,
          });
        }
        return { ...ctx, accountId: slot.account.id };
      } catch (e) {
        lastError = e;
        this.#onRefreshFailure(slot, e);
        skip.add(slot.account.id);
      }
    }
  }

  async forceRefreshToken(accountId?: string): Promise<void> {
    const slot = accountId ? this.#slots.get(accountId) : undefined;
    if (!slot) throw new Error(`unknown pool account: ${accountId}`);
    await slot.manager.forceRefreshToken();
  }

  /** `/kiro/usage`: the usage of the first usable account. */
  async getUsageLimits(): Promise<UsageLimitsResponse> {
    const slot = this.#pick({}, new Set())?.slot;
    if (!slot) throw this.#noAccountError(new Set());
    return slot.manager.getUsageLimits();
  }

  reportOutcome(accountId: string | undefined, outcome: AccountOutcome): void {
    const slot = accountId ? this.#slots.get(accountId) : undefined;
    if (!slot) return;
    const { stats } = slot.account;
    const now = Date.now();
    if (outcome.kind === 'success') {
      stats.requests++;
      stats.lastUsedAt = new Date(now).toISOString();
      slot.hold.strikes = 0;
      if (outcome.model) slot.modelHolds.delete(outcome.model);
      if (slot.cooldownUntil <= now) slot.cooldownReason = undefined;
      this.#store.scheduleSave();
      return;
    }
    stats.failures++;
    stats.lastErrorAt = new Date(now).toISOString();
    switch (outcome.kind) {
      case 'rate_limited': {
        const why = outcome.reason ? `rate limited (429 ${outcome.reason})` : 'rate limited (429)';
        this.#hold(slot, slot.hold, outcome, why);
        stats.lastError = why;
        break;
      }
      case 'capacity': {
        const why = `model capacity${outcome.model ? ` (${outcome.model})` : ''}`;
        let hold = slot.hold;
        if (outcome.model) {
          hold = slot.modelHolds.get(outcome.model) ?? newHold();
          slot.modelHolds.set(outcome.model, hold);
        }
        this.#hold(slot, hold, outcome, why, outcome.model);
        stats.lastError = why;
        break;
      }
      case 'quota_exhausted': {
        // The request already proved the account cannot serve: disable now (until the
        // last known reset, else progressive 5 -> 10 -> 15 min back-off), then ask the
        // upstream for the real reset time. An account disabled by hand meanwhile stays
        // a manual disable.
        stats.lastError = 'quota exhausted';
        if (!slot.account.enabled && slot.account.autoEnableAt === undefined) break;
        const known = Date.parse(slot.account.quota?.resetsAt ?? '');
        if (known > now) {
          slot.quotaRetryStrikes = 0;
          this.#autoDisable(slot, known, 'request rejected');
        } else {
          this.#autoDisable(slot, now + this.#currentQuotaRetryMs(slot), 'request rejected');
        }
        this.#checkQuota(slot, 'request rejected');
        break;
      }
      case 'unauthorized':
        this.#cool(slot, now + COOLDOWN.unauthorizedMs, 'upstream rejected the credential');
        stats.lastError = slot.cooldownReason;
        break;
      case 'egress_failed':
        stats.lastError = `egress ${outcome.egress} could not connect`;
        break;
    }
    this.#store.scheduleSave();
  }

  /**
   * Credits billed upstream for a request this account served. The quota itself stays the
   * last upstream snapshot, because the billing event does not say which grant (monthly or
   * extra) paid for the request; the credits only add up in `quota.sinceCheck`.
   */
  recordCredits(accountId: string, credits: number): void {
    const slot = this.#slots.get(accountId);
    if (!slot || !Number.isFinite(credits)) return;
    slot.account.stats.credits += credits;
    const q = slot.account.quota;
    if (q) q.sinceCheck = (q.sinceCheck ?? 0) + credits;
    this.#store.scheduleSave();
    const now = Date.now();
    if (
      slot.account.enabled &&
      quotaEstimateExhausted(q, now) &&
      now - slot.estimateCheckAt >= QUOTA.estimateGapMs &&
      !this.#quotaChecks.has(accountId)
    ) {
      slot.estimateCheckAt = now;
      this.#checkQuota(slot, 'billed credits reached the limit');
    }
  }

  /** Wait for the quota queries the pool started on its own (tests, shutdown). */
  async settleQuotaChecks(): Promise<void> {
    while (this.#quotaChecks.size > 0) await Promise.all(this.#quotaChecks.values());
  }

  /**
   * Within 3 min before `autoEnableAt`, pre-warm the token once; at `autoEnableAt`, query
   * upstream quota FIRST while keeping the account disabled, and only re-enable once upstream
   * confirms available credits (if still used up or the query fails, keep disabled and retry
   * with 5 -> 10 -> 15 min back-off). Accounts without `autoEnableAt` (disabled by hand, or
   * invalid refresh token) are never touched.
   */
  async sweepAutoEnable(now = Date.now()): Promise<void> {
    const prewarms: Promise<void>[] = [];
    for (const slot of this.#slots.values()) {
      const autoEnableAt = slot.account.autoEnableAt;
      const at = Date.parse(autoEnableAt ?? '');
      if (slot.account.enabled || !Number.isFinite(at)) continue;
      // About to talk upstream again: an account that never had an egress gets one first.
      if (at - now <= QUOTA.prewarmMs) this.#ensureEgress(slot);

      if (at > now) {
        if (at - now <= QUOTA.prewarmMs && slot.prewarmedFor !== autoEnableAt) {
          slot.prewarmedFor = autoEnableAt;
          prewarms.push(this.#prewarmToken(slot));
        }
        continue;
      }

      this.#probeAutoEnable(slot, now);
    }
    if (prewarms.length > 0) await Promise.all(prewarms);
    await this.settleQuotaChecks();
  }

  /** Run `sweepAutoEnable` every minute (unref'd). */
  startAutoEnable(intervalMs = QUOTA.sweepMs): void {
    if (this.#sweepTimer) return;
    this.#sweepTimer = setInterval(() => void this.sweepAutoEnable(), intervalMs);
    this.#sweepTimer.unref();
  }

  stopAutoEnable(): void {
    if (this.#sweepTimer) clearInterval(this.#sweepTimer);
    this.#sweepTimer = undefined;
  }

  /** Sum of the last upstream quota snapshots of enabled accounts; `extra` is the active bonus / trial credits. */
  aggregateQuota(): {
    limit: number;
    current: number;
    extra: { limit: number; current: number };
    sinceCheck: number;
  } {
    let limit = 0;
    let current = 0;
    let sinceCheck = 0;
    const extra = { limit: 0, current: 0 };
    for (const s of this.#slots.values()) {
      if (!s.account.enabled || !s.account.quota) continue;
      limit += s.account.quota.limit;
      current += s.account.quota.current;
      sinceCheck += s.account.quota.sinceCheck ?? 0;
      if (s.account.quota.extra) {
        extra.limit += s.account.quota.extra.limit;
        extra.current += s.account.quota.extra.current;
      }
    }
    return { limit, current, extra, sinceCheck };
  }

  /**
   * Credits the enabled accounts have left by their last upstream snapshots: the monthly plan
   * plus the active extra grants, minus what was billed since each snapshot, never below 0
   * per account. Accounts never queried count 0.
   */
  creditsLeft(now = Date.now()): number {
    let left = 0;
    for (const s of this.#slots.values()) {
      const q = s.account.quota;
      if (!s.account.enabled || !q) continue;
      const plan = Math.max(0, q.limit - q.current);
      left += Math.max(0, plan + extraLeft(q, now) - (q.sinceCheck ?? 0));
    }
    return left;
  }

  // ==========================================================================
  // Admin operations
  // ==========================================================================

  list(): AccountView[] {
    const now = Date.now();
    return [...this.#slots.values()].map((s) => {
      const creds = s.manager.credentials();
      const cooling = s.cooldownUntil > now;
      const throttles: ThrottleView[] = [];
      if (s.hold.until > now) {
        throttles.push({ until: new Date(s.hold.until).toISOString(), reason: s.hold.reason });
      }
      for (const [model, h] of s.modelHolds) {
        if (h.until > now) {
          throttles.push({ model, until: new Date(h.until).toISOString(), reason: h.reason });
        }
      }
      return {
        id: s.account.id,
        name: s.account.name,
        enabled: s.account.enabled,
        source: s.account.source,
        createdAt: s.account.createdAt,
        startUrl: s.account.startUrl,
        region: creds.region,
        email: s.account.email,
        subscription: s.account.subscription,
        quota: s.account.quota,
        quotaCheckFailed: s.quotaCheckFailed,
        disabledReason: s.account.disabledReason,
        autoEnableAt: s.account.enabled ? undefined : s.account.autoEnableAt,
        status: !s.account.enabled ? 'disabled' : cooling ? 'cooling' : 'ok',
        cooldownUntil: cooling ? new Date(s.cooldownUntil).toISOString() : undefined,
        cooldownReason: cooling ? s.cooldownReason : undefined,
        throttles: throttles.length > 0 ? throttles : undefined,
        inflight: s.inflight,
        tokenExpiresAt: creds.expiresAt,
        hasRefreshToken: Boolean(creds.refreshToken),
        models: s.account.models,
        egress: egressOf(s.account.egress),
        egressDownUntil: downIso(egressOf(s.account.egress), now),
        stats: s.account.stats,
        audit: auditView(s.account),
      };
    });
  }

  // ==========================================================================
  // Egress (per-account network exit, see kiro/egress.ts)
  // ==========================================================================

  /** Every configured egress with how many accounts use it. */
  egressOverview(): EgressView[] {
    const now = Date.now();
    return egressIds().map((id) => {
      let enabled = 0;
      let total = 0;
      for (const s of this.#slots.values()) {
        if (egressOf(s.account.egress) !== id) continue;
        total++;
        if (s.account.enabled) enabled++;
      }
      return { id, enabled, total, downUntil: downIso(id, now) };
    });
  }

  /** The egress with the fewest enabled accounts (configuration order breaks ties). */
  leastUsedEgress(): string {
    let best = DIRECT_EGRESS;
    let bestCount = Number.POSITIVE_INFINITY;
    for (const row of this.egressOverview()) {
      if (row.enabled < bestCount) {
        best = row.id;
        bestCount = row.enabled;
      }
    }
    return best;
  }

  /**
   * Split the enabled accounts evenly over every egress, moving as few as possible: each
   * egress keeps up to its share (earliest-added first), the rest go to the egresses below
   * theirs. With 19 accounts and three egresses that is 7 / 6 / 6, `direct` first.
   * Disabled accounts are left where they are.
   */
  balanceEgress(): { moved: number; counts: Record<string, number> } {
    const names = egressIds();
    const enabled = [...this.#slots.values()]
      .filter((s) => s.account.enabled)
      .sort((a, b) => a.account.createdAt.localeCompare(b.account.createdAt));
    const base = Math.floor(enabled.length / names.length);
    const extra = enabled.length % names.length;
    const target = new Map(names.map((n, i) => [n, base + (i < extra ? 1 : 0)]));
    const kept = new Map(names.map((n) => [n, 0]));
    const overflow: Slot[] = [];
    for (const s of enabled) {
      const n = s.account.egress;
      if (n !== undefined && isKnownEgress(n) && (kept.get(n) ?? 0) < (target.get(n) ?? 0)) {
        kept.set(n, (kept.get(n) ?? 0) + 1);
      } else {
        overflow.push(s);
      }
    }
    let moved = 0;
    for (const s of overflow) {
      const to = names.find((n) => (kept.get(n) ?? 0) < (target.get(n) ?? 0)) ?? DIRECT_EGRESS;
      kept.set(to, (kept.get(to) ?? 0) + 1);
      if (egressOf(s.account.egress) !== to) moved++;
      s.account.egress = to;
    }
    this.#store.saveNow();
    const counts = Object.fromEntries(kept);
    getLogger().info({ msg: 'pool egress balanced', moved, counts });
    return { moved, counts };
  }

  /**
   * An egress was removed: its enabled accounts go one by one to the least used egress left,
   * its disabled ones get one when they are enabled again. Returns how many were moved.
   */
  releaseEgress(id: string): number {
    let moved = 0;
    const slots = [...this.#slots.values()]
      .filter((s) => s.account.egress === id)
      .sort((a, b) => a.account.createdAt.localeCompare(b.account.createdAt));
    // Accounts still pointing at the removed id count nowhere, so each pick sees the real load.
    for (const s of slots) {
      if (!s.account.enabled) {
        s.account.egress = undefined;
        continue;
      }
      moved++;
      // Only `direct` left: unassigned, which is direct.
      s.account.egress = egressIds().length > 1 ? this.leastUsedEgress() : undefined;
    }
    if (slots.length > 0) this.#store.saveNow();
    getLogger().info({ msg: 'pool egress released', egress: id, moved });
    return moved;
  }

  /** Give an account that never had an egress the least used one, before it talks upstream. */
  #ensureEgress(slot: Slot): void {
    if (slot.account.egress !== undefined || egressIds().length <= 1) return;
    slot.account.egress = this.leastUsedEgress();
    this.#store.saveNow();
    getLogger().info({
      msg: 'pool account egress assigned',
      account: slot.account.id,
      egress: slot.account.egress,
    });
  }

  has(id: string): boolean {
    return this.#slots.has(id);
  }

  nameOf(id: string): string | undefined {
    return this.#slots.get(id)?.account.name;
  }

  /** The egress of one account (`direct` when unknown or never assigned). */
  egressOfAccount(id: string): string {
    return egressOf(this.#slots.get(id)?.account.egress);
  }

  /**
   * Accounts with their current credentials, in a shape `parseImport` reads back
   * (`{ accounts: [{ name, email, startUrl, credentials }] }`). The access token
   * is left out: it is short-lived and the importing side refreshes anyway.
   * Unknown ids are skipped; no ids = every account, disabled ones included.
   */
  exportAccounts(ids?: readonly string[]): ExportedAccount[] {
    const slots = ids
      ? ids.map((id) => this.#slots.get(id)).filter((s): s is Slot => s !== undefined)
      : [...this.#slots.values()];
    return slots.map((s) => {
      const { accessToken: _access, expiresAt: _expires, ...credentials } = s.manager.credentials();
      return {
        name: s.account.name,
        email: s.account.email,
        subscription: s.account.subscription,
        source: s.account.source,
        startUrl: s.account.startUrl,
        credentials,
      };
    });
  }

  /**
   * Keep an imported account even when its initial quota check fails.
   *
   * A refresh token some account already holds (disabled and kiro-cli accounts included; for
   * kiro-cli also the token in its SQLite now) is refused: two accounts refreshing one token
   * invalidate each other. An API key already in the pool is refused the same way — it is one
   * account's quota either way. Nothing is added; the result is `duplicate`, carries the
   * holder's id and names it. The check is synchronous and runs before the first `await`, so
   * two imports of one credential at the same time cannot both pass it.
   */
  async addAccount(
    input: NewAccount,
  ): Promise<{ id: string; verified: boolean; duplicate?: true; error?: string }> {
    const holder = this.#holderOf(input.credentials);
    if (holder) {
      return {
        id: holder.account.id,
        verified: false,
        duplicate: true,
        error: `credential already exists in account "${holder.account.name}" (same refresh token); not added`,
      };
    }
    const id = newAccountId();
    const account: StoredAccount = {
      id,
      name: input.name?.trim() || placeholderName(id),
      enabled: true,
      createdAt: new Date().toISOString(),
      source: input.source,
      startUrl: input.startUrl,
      credentials: { ...input.credentials },
      egress:
        input.egress !== undefined && isKnownEgress(input.egress)
          ? input.egress
          : egressIds().length > 1
            ? this.leastUsedEgress()
            : undefined,
      stats: emptyStats(),
      audit: emptyAudit(),
    };
    this.#store.add(account);
    const slot = this.#makeSlot(account, this.#storePersistence(id));
    this.#slots.set(id, slot);
    try {
      await slot.manager.acquireContext();
    } catch (e) {
      this.#onRefreshFailure(slot, e);
      return { id, verified: false, error: e instanceof Error ? e.message : String(e) };
    }
    try {
      await this.refreshAccount(id);
      return { id, verified: true };
    } catch {
      return {
        id,
        verified: false,
        error: 'account saved, but the quota query failed; query its quota again later',
      };
    }
  }

  /**
   * The account whose current credential is this one, told by its long-lived secret: the
   * refresh token, or for an API-key account the key itself (it has no refresh token, so
   * without this a key pasted twice would become two accounts sharing one quota).
   * Compared in constant time.
   */
  #holderOf(credentials: KiroCredentials): Slot | undefined {
    const apiKey = apiKeyOf(credentials);
    if (apiKey) {
      for (const s of this.#slots.values()) {
        const held = apiKeyOf(s.manager.credentials());
        if (held && constantTimeEq(held, apiKey)) return s;
      }
      return undefined;
    }
    const refreshToken = credentials.refreshToken;
    if (!refreshToken) return undefined;
    for (const s of this.#slots.values()) {
      const held = s.manager.credentials().refreshToken;
      if (held && constantTimeEq(held, refreshToken)) return s;
    }
    const cli = this.#slots.get(KIRO_CLI_ACCOUNT_ID);
    const onDisk = cli && this.#kiroCliDiskRefreshToken();
    if (onDisk && constantTimeEq(onDisk, refreshToken)) return cli;
    return undefined;
  }

  /**
   * Put a new credential on an account that already exists, keeping everything else.
   *
   * This is what "log in again" and "paste a new credential" do: the account keeps its id,
   * name, egress, stats and credit audit, so a re-login after the refresh token was rejected
   * does not start a new account with an empty history.
   *
   * The new credential is proved **before** anything is written: a throwaway
   * `SingleTokenManager` with no persistence refreshes it and queries the upstream quota, and
   * the email it answers must be the one this account already knows. A different email means
   * two people's usage would be counted on one account, so it is refused. Only after both
   * pass does the slot get rebuilt; until then the old credential is not touched by one byte
   * (the throwaway manager writes nowhere, so even its refresh cannot leak into the store).
   *
   * Refused (nothing changed, `CredentialRefusedError`): the kiro-cli account, whose
   * credential lives in kiro-cli's own SQLite; a refresh token another pool account already
   * holds; an email that is not this account's.
   */
  async replaceCredentials(id: string, input: ReplacementCredentials): Promise<{ email?: string }> {
    const slot = this.#slots.get(id);
    if (!slot) throw new Error(`unknown pool account: ${id}`);
    if (slot.account.source === KIRO_CLI_ACCOUNT_ID) {
      throw new CredentialRefusedError(
        'the kiro-cli account takes its credential from kiro-cli; log in with kiro-cli itself',
      );
    }
    const holder = this.#holderOf(input.credentials);
    if (holder && holder.account.id !== id) {
      throw new CredentialRefusedError(
        `credential already exists in account "${holder.account.name}" (same refresh token); not replaced`,
      );
    }

    const source = input.source ?? (slot.account.source as Exclude<AccountSource, 'kiro-cli'>);
    const startUrl = input.startUrl ?? slot.account.startUrl;
    const egress = slot.account.egress;
    const probe = new SingleTokenManager(
      this.#config,
      input.credentials,
      // Writes nowhere and re-reads nothing: a credential that fails verification must leave
      // both the store and the account's live credential exactly as they were.
      { save: () => undefined, reload: () => undefined },
      () => egress,
      input.credentials.profileArn
        ? undefined
        : source === 'social'
          ? async () => socialProfile()
          : (token, http) => resolveImportedProfile(token, startUrl, http),
    );
    await probe.acquireContext();
    const usage = await probe.getUsageLimits();
    const email = usage.userInfo?.email;
    const known = slot.account.email;
    if (known && email && known.toLowerCase() !== email.toLowerCase()) {
      throw new CredentialRefusedError(
        `the new credential belongs to a different account (expected ${known}); not replaced`,
      );
    }

    const account = slot.account;
    account.credentials = probe.credentials();
    account.source = source;
    account.startUrl = startUrl;
    if (email) account.email = email;
    const fresh = this.#makeSlot(account, this.#storePersistence(id));
    this.#slots.set(id, fresh);
    this.#enable(fresh);
    this.#store.saveNow();
    getLogger().info({ msg: 'pool account credential replaced', account: id, source });
    // Quota, models and the subscription come from the account the credential now points at.
    await this.refreshAccount(id).catch(() => undefined);
    return { email: account.email };
  }

  /**
   * The refresh token in kiro-cli's SQLite right now, read-only. kiro-cli refreshes and writes
   * back on its own while the pool still holds the old one. Unreadable = not compared: a broken
   * store must not fail an import.
   */
  #kiroCliDiskRefreshToken(): string | undefined {
    if (!this.#kiroCliSource) return undefined;
    try {
      return reloadFromSqlite(this.#kiroCliSource)?.credentials.refreshToken;
    } catch {
      return undefined;
    }
  }

  update(id: string, patch: { name?: string; enabled?: boolean; egress?: string }): boolean {
    const slot = this.#slots.get(id);
    if (!slot) return false;
    if (patch.egress !== undefined && !isKnownEgress(patch.egress)) {
      throw new Error(`unknown egress: ${patch.egress}`);
    }
    const before = slot.account.name;
    const name = patch.name?.trim();
    if (name) slot.account.name = name;
    if (patch.egress !== undefined) slot.account.egress = patch.egress;
    if (patch.enabled === true) {
      this.#ensureEgress(slot);
      this.#enable(slot);
    } else if (patch.enabled === false) {
      // Disabled by hand: stays off until enabled by hand, whatever disabled it before.
      slot.account.enabled = false;
      slot.account.disabledReason = undefined;
      slot.account.autoEnableAt = undefined;
      slot.quotaRetryStrikes = 0;
      slot.prewarmedFor = undefined;
    }
    this.#store.saveNow();
    if (slot.account.name !== before) this.#emitRename(slot, before);
    return true;
  }

  /** Remove an account. The kiro-cli account can only be disabled. */
  remove(id: string): boolean {
    const slot = this.#slots.get(id);
    if (!slot || slot.account.source === KIRO_CLI_ACCOUNT_ID) return false;
    this.#slots.delete(id);
    for (const [k, v] of this.#affinity) if (v.id === id) this.#affinity.delete(k);
    return this.#store.remove(id);
  }

  /** Quota and model list together (the admin "查额度" action, startup, a new account). */
  async refreshAccount(id: string): Promise<StoredAccount['quota']> {
    const [quota] = await Promise.all([
      this.refreshQuota(id),
      this.refreshModels(id).catch(() => undefined),
    ]);
    return quota;
  }

  /**
   * Query which models the account's plan offers. Requests for other models
   * skip the account; until the first successful query it is not filtered.
   */
  async refreshModels(id: string): Promise<readonly string[]> {
    const slot = this.#slots.get(id);
    if (!slot) throw new Error(`unknown pool account: ${id}`);
    let models: string[];
    try {
      models = [...new Set(await slot.manager.listAvailableModels())].sort();
    } catch (e) {
      getLogger().warn({
        msg: 'pool account model list query failed',
        account: id,
        error: e instanceof Error ? e.message : String(e),
      });
      throw e;
    }
    const before = slot.account.models;
    if (!before || before.join('\n') !== models.join('\n')) {
      getLogger().info({
        msg: 'pool account models updated',
        account: id,
        count: models.length,
        added: before ? models.filter((m) => !before.includes(m)) : undefined,
        removed: before?.filter((m) => !models.includes(m)),
      });
    }
    slot.account.models = models;
    slot.account.modelsCheckedAt = new Date().toISOString();
    this.#store.saveNow();
    return models;
  }

  /** Query the upstream quota (and account email) of one account. */
  async refreshQuota(id: string): Promise<StoredAccount['quota']> {
    return this.#refreshQuota(id);
  }

  async #refreshQuota(
    id: string,
    opts?: { enableIfAvailable?: boolean; now?: number },
  ): Promise<StoredAccount['quota']> {
    const slot = this.#slots.get(id);
    if (!slot) throw new Error(`unknown pool account: ${id}`);
    let raw: UsageLimitsResponse;
    try {
      raw = await slot.manager.getUsageLimits();
      slot.quotaCheckFailed = undefined;
    } catch (e) {
      slot.quotaCheckFailed = true;
      throw e;
    }
    const b = raw.usageBreakdownList?.[0];
    const extra = extraQuotaOf(b);
    const now = opts?.now ?? Date.now();
    const resetAt = (b?.nextDateReset ?? raw.nextDateReset ?? 0) * 1000;
    const quota = {
      limit: b?.usageLimitWithPrecision ?? b?.usageLimit ?? 0,
      current: b?.currentUsageWithPrecision ?? b?.currentUsage ?? 0,
      ...(extra ? { extra } : {}),
      sinceCheck: 0,
      checkedAt: new Date(now).toISOString(),
      ...(resetAt > 0 ? { resetsAt: new Date(resetAt).toISOString() } : {}),
    };
    slot.account.quota = quota;
    this.#audit(slot, quota, now);
    const before = slot.account.name;
    if (raw.userInfo?.email) {
      slot.account.email = raw.userInfo.email;
      if (before === placeholderName(id)) slot.account.name = raw.userInfo.email;
    }
    if (raw.subscriptionInfo?.subscriptionTitle) {
      slot.account.subscription = raw.subscriptionInfo.subscriptionTitle;
    }
    // Upstream is the judge. Used up: disable until the reset (a reset time already past
    // means the upstream has not rolled over yet, so probe again with 5 -> 10 -> 15 min
    // back-off). An account the pool already disabled for quota takes the fresh reset time
    // either way; it is turned back on by the sweep only after upstream confirms credits
    // are available (or by hand). Accounts disabled by hand are left alone.
    // Upstream showing credits left right after a rejected request is a conflict (the
    // snapshot can lag): keep disabled and re-probe with 5 -> 10 -> 15 min back-off.
    const autoDisabled = !slot.account.enabled && slot.account.autoEnableAt !== undefined;
    if (quotaExhausted(quota, now) && (slot.account.enabled || autoDisabled)) {
      let until: number;
      if (resetAt > now) {
        until = resetAt;
        slot.quotaRetryStrikes = 0;
      } else {
        until = now + this.#nextQuotaRetryMs(slot);
      }
      this.#autoDisable(slot, until, 'upstream quota query');
    } else if (autoDisabled) {
      if (opts?.enableIfAvailable) {
        getLogger().info({
          msg: 'pool account re-enabled after quota reset',
          account: id,
          auto_enable_at: slot.account.autoEnableAt,
        });
        this.#enable(slot);
      } else {
        const retryMs = this.#nextQuotaRetryMs(slot);
        const currentAt = Date.parse(slot.account.autoEnableAt ?? '');
        const until = Number.isFinite(currentAt)
          ? Math.min(currentAt, now + retryMs)
          : now + retryMs;
        slot.account.autoEnableAt = new Date(until).toISOString();
        slot.prewarmedFor = undefined;
        getLogger().warn({
          msg: 'pool account was rejected for quota but the upstream shows credits left',
          account: id,
          auto_enable_at: slot.account.autoEnableAt,
        });
      }
    }
    this.#store.saveNow();
    if (slot.account.name !== before) this.#emitRename(slot, before);
    return quota;
  }

  /** Run the credit audit on a fresh quota snapshot and log when the mark changes. */
  #audit(slot: Slot, quota: NonNullable<StoredAccount['quota']>, now: number): void {
    slot.account.audit ??= emptyAudit();
    const audit = slot.account.audit;
    const change = auditCredits(audit, quota, slot.account.stats.credits, now);
    if (!change) return;
    const fields = {
      account: slot.account.id,
      gap: audit.lastCheck?.gap,
      upstream: audit.lastCheck?.upstream,
      ours: audit.lastCheck?.ours,
      baseline: audit.period?.baseline,
    };
    if (change === 'marked') {
      getLogger().warn({ msg: 'pool account credits used elsewhere', ...fields });
    } else {
      getLogger().info({ msg: 'pool account credit audit mark cleared', ...fields });
    }
  }

  /** Refresh every enabled account once (startup self-check). */
  async warmup(): Promise<void> {
    await Promise.all(
      [...this.#slots.values()]
        .filter((s) => s.account.enabled)
        .map(async (s) => {
          try {
            await s.manager.acquireContext();
            await this.refreshAccount(s.account.id).catch(() => undefined);
          } catch (e) {
            this.#onRefreshFailure(s, e);
          }
        }),
    );
  }

  /** Re-read the model list of every enabled account (plans change without notice). */
  async refreshAllModels(): Promise<void> {
    await Promise.all(
      [...this.#slots.values()]
        .filter((s) => s.account.enabled)
        .map((s) => this.refreshModels(s.account.id).catch(() => undefined)),
    );
  }

  // ==========================================================================
  // Internals
  // ==========================================================================

  #pick(opts: AcquireOptions, skip: ReadonlySet<string>): Picked | undefined {
    const now = Date.now();
    const { model } = opts;
    const ok = (s: Slot | undefined): s is Slot => !!s && inRotation(s, model, skip, now);

    // A throttle retry stays on the account it already used.
    const stay = opts.stayOn ? this.#slots.get(opts.stayOn) : undefined;
    if (ok(stay)) return { slot: stay, how: 'sticky', bind: 'keep' };

    // A known conversation stays home, even while home is on a throttle hold —
    // unless home already carries `poolMaxInflight` requests and another account
    // in rotation is idle-er and not on hold: then this one request spills there
    // (the conversation keeps its home). This only matters when parallel agents
    // share one conversation id (the client did not identify its subagents).
    const maxInflight = this.#config.poolMaxInflight ?? DEFAULT_MAX_INFLIGHT;
    let moved = false;
    if (opts.affinityKey) {
      const home = this.#home(opts.affinityKey, now);
      if (ok(home)) {
        if (maxInflight > 0 && home.inflight >= maxInflight) {
          const spill = this.#leastLoaded(ok, model, now);
          if (
            spill &&
            spill !== home &&
            spill.inflight < home.inflight &&
            holdUntil(spill, model) <= now
          ) {
            return { slot: spill, how: 'spilled', bind: 'keep' };
          }
        }
        return { slot: home, how: 'sticky', bind: 'pin' };
      }
      moved = home !== undefined;
    }

    // Room and no hold: an account worth starting on without waiting for it.
    const free = (s: Slot | undefined): s is Slot =>
      ok(s) && (maxInflight <= 0 || s.inflight < maxInflight) && holdUntil(s, model) <= now;

    // A new subagent starts on its root conversation's account when that has room.
    if (!moved && opts.rootKey && opts.rootKey !== opts.affinityKey) {
      const root = this.#home(opts.rootKey, now);
      if (free(root)) return { slot: root, how: 'root', bind: 'pin' };
    }

    // No account yet: the one whose upstream cache holds the most of this prompt. A full or
    // held one is passed over rather than waited for, and the conversation is not bound to it.
    const cached = opts.promptShape && this.#mostCached(opts.promptShape, free);
    if (cached) {
      return moved
        ? { slot: cached, how: 'moved', bind: 'drop' }
        : { slot: cached, how: 'content', bind: 'keep' };
    }

    const best = this.#leastLoaded(ok, model, now);
    return best ? { slot: best, how: moved ? 'moved' : 'new', bind: 'pin' } : undefined;
  }

  /**
   * Among `eligible` accounts, the one whose upstream cache holds the longest prefix of `shape`
   * (`cachedPrefixTokens`); ties: fewer in flight, then least recently picked. Undefined when
   * no eligible account holds any of it.
   */
  #mostCached(shape: PromptShape, eligible: (s: Slot) => boolean): Slot | undefined {
    let best: Slot | undefined;
    let bestTokens = 0;
    for (const [id, tokens] of cachedPrefixTokens(shape)) {
      const s = this.#slots.get(id);
      if (!s || tokens <= 0 || !eligible(s)) continue;
      if (
        !best ||
        tokens > bestTokens ||
        (tokens === bestTokens &&
          (s.inflight < best.inflight ||
            (s.inflight === best.inflight && s.lastPickedAt < best.lastPickedAt)))
      ) {
        best = s;
        bestTokens = tokens;
      }
    }
    return best;
  }

  /**
   * New placement: not on hold first, then fewest in flight, then least recently
   * picked. If every candidate is on hold, the one that frees up first.
   */
  #leastLoaded(ok: (s: Slot) => boolean, model: string | undefined, now: number): Slot | undefined {
    let best: Slot | undefined;
    let bestHold = 0;
    for (const s of this.#slots.values()) {
      if (!ok(s)) continue;
      const h = Math.max(holdUntil(s, model), now);
      if (
        !best ||
        h < bestHold ||
        (h === bestHold &&
          (s.inflight < best.inflight ||
            (s.inflight === best.inflight && s.lastPickedAt < best.lastPickedAt)))
      ) {
        best = s;
        bestHold = h;
      }
    }
    return best;
  }

  #home(key: string, now: number): Slot | undefined {
    const hit = this.#affinity.get(key);
    return hit && now - hit.at < AFFINITY_TTL_MS ? this.#slots.get(hit.id) : undefined;
  }

  /** Count this request against `slot` until its response closes; moves on failover. */
  #lease(reqCtx: RequestContext, slot: Slot): void {
    reqCtx.poolLease?.release();
    let released = false;
    slot.inflight++;
    reqCtx.poolLease = {
      accountId: slot.account.id,
      release: () => {
        if (released) return;
        released = true;
        slot.inflight = Math.max(0, slot.inflight - 1);
      },
    };
  }

  /**
   * Start (or keep) a back-off hold. A throttle that lands while the hold is
   * still running came from a request sent before it began, so it neither
   * escalates the step nor shortens the hold; an upstream Retry-After can only
   * lengthen it.
   */
  #hold(
    slot: Slot,
    hold: Hold,
    outcome: { retryAfterSeconds?: number },
    reason: string,
    model?: string,
  ): void {
    const now = Date.now();
    const capS = this.#config.poolBackoffMaxS ?? BACKOFF.defaultMaxS;
    const running = hold.until > now;
    if (running && outcome.retryAfterSeconds === undefined) return;
    const ms = backoffMs(hold.strikes, capS, outcome.retryAfterSeconds);
    hold.until = Math.max(hold.until, now + ms);
    hold.reason = reason;
    if (!running) hold.strikes++;
    getLogger().info({
      msg: 'pool account throttled, requests wait on it',
      account: slot.account.id,
      model,
      reason,
      hold_ms: hold.until - now,
      strikes: hold.strikes,
    });
  }

  #throttledError(waitMs: number): ProviderError {
    return new ProviderError(
      {
        kind: 'rate_limited',
        status: 429,
        retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
      },
      '',
      'pool throttle wait budget used up',
    );
  }

  #setAffinity(key: string, id: string): void {
    this.#affinity.delete(key);
    this.#affinity.set(key, { id, at: Date.now() });
    if (this.#affinity.size > AFFINITY_MAX) {
      const oldest = this.#affinity.keys().next().value;
      if (oldest !== undefined) this.#affinity.delete(oldest);
    }
  }

  #emitRename(slot: Slot, from: string): void {
    for (const listener of this.#renameListeners) {
      try {
        listener(slot.account.id, from, slot.account.name);
      } catch (e) {
        getLogger().warn({ msg: 'account rename listener failed', error: String(e) });
      }
    }
  }

  #currentQuotaRetryMs(slot: Slot): number {
    const steps = QUOTA.retryStepsMs;
    const idx = Math.min(slot.quotaRetryStrikes, steps.length - 1);
    return steps[idx] ?? 15 * 60_000;
  }

  #nextQuotaRetryMs(slot: Slot): number {
    const ms = this.#currentQuotaRetryMs(slot);
    slot.quotaRetryStrikes++;
    return ms;
  }

  /** Quota used up: out of rotation until `until`, when the sweep probes and re-enables if ready. */
  #autoDisable(slot: Slot, until: number, trigger: string): void {
    const wasEnabled = slot.account.enabled;
    slot.account.enabled = false;
    slot.account.disabledReason = QUOTA_DISABLED_REASON;
    slot.account.autoEnableAt = new Date(until).toISOString();
    slot.prewarmedFor = undefined;
    this.#store.saveNow();
    getLogger().warn({
      msg: wasEnabled ? 'pool account disabled, quota used up' : 'pool account quota re-checked',
      account: slot.account.id,
      trigger,
      auto_enable_at: slot.account.autoEnableAt,
    });
  }

  /** Same clean slate as an admin enable. */
  #enable(slot: Slot): void {
    slot.account.enabled = true;
    slot.account.disabledReason = undefined;
    slot.account.autoEnableAt = undefined;
    slot.quotaRetryStrikes = 0;
    slot.prewarmedFor = undefined;
    slot.cooldownUntil = 0;
    slot.cooldownReason = undefined;
    slot.hold = newHold();
    slot.modelHolds.clear();
  }

  /** Pre-warm the token shortly before `autoEnableAt` while keeping the account disabled. */
  async #prewarmToken(slot: Slot): Promise<void> {
    try {
      await slot.manager.acquireContext();
      getLogger().info({
        msg: 'pool account token pre-warmed before quota reset',
        account: slot.account.id,
        auto_enable_at: slot.account.autoEnableAt,
      });
    } catch (e) {
      if (e instanceof RefreshTokenInvalidError) {
        this.#disableInvalidRefresh(slot, e);
        return;
      }
      getLogger().warn({
        msg: 'pool account token pre-warm failed',
        account: slot.account.id,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /** Probe upstream quota after `autoEnableAt`; re-enable only when upstream confirms credits. */
  #probeAutoEnable(slot: Slot, now: number): void {
    const id = slot.account.id;
    if (this.#quotaChecks.has(id)) return;
    const run = (async () => {
      try {
        await this.#refreshQuota(id, { enableIfAvailable: true, now });
      } catch (e) {
        // Account may have been toggled by hand while the query was in flight.
        if (slot.account.enabled || slot.account.autoEnableAt === undefined) return;
        if (e instanceof RefreshTokenInvalidError) {
          this.#disableInvalidRefresh(slot, e);
          return;
        }
        const retryMs = this.#nextQuotaRetryMs(slot);
        slot.account.autoEnableAt = new Date(now + retryMs).toISOString();
        slot.prewarmedFor = undefined;
        this.#store.saveNow();
        getLogger().warn({
          msg: 'pool account auto-enable quota probe failed, keeping disabled',
          account: id,
          next_retry_at: slot.account.autoEnableAt,
          error: e instanceof Error ? e.message : String(e),
        });
      } finally {
        this.#quotaChecks.delete(id);
      }
    })();
    this.#quotaChecks.set(id, run);
  }

  /** Query the upstream quota in the background; one query in flight per account. */
  #checkQuota(slot: Slot, trigger: string): void {
    const id = slot.account.id;
    if (this.#quotaChecks.has(id)) return;
    const run = (async () => {
      try {
        await this.#refreshQuota(id);
      } catch (e) {
        if (e instanceof RefreshTokenInvalidError) {
          this.#disableInvalidRefresh(slot, e);
          return;
        }
        getLogger().warn({
          msg: 'pool account quota check failed',
          account: id,
          trigger,
          error: e instanceof Error ? e.message : String(e),
        });
      } finally {
        this.#quotaChecks.delete(id);
      }
    })();
    this.#quotaChecks.set(id, run);
  }

  #disableInvalidRefresh(slot: Slot, e: RefreshTokenInvalidError): void {
    slot.account.enabled = false;
    slot.account.disabledReason = 'refresh token rejected — log this account in again';
    slot.account.autoEnableAt = undefined;
    slot.quotaRetryStrikes = 0;
    slot.prewarmedFor = undefined;
    getLogger().warn({ msg: 'pool account disabled', account: slot.account.id, error: e.message });
    this.#store.saveNow();
  }

  #cool(slot: Slot, until: number, reason: string): void {
    slot.cooldownUntil = Math.max(slot.cooldownUntil, until);
    slot.cooldownReason = reason;
    getLogger().warn({
      msg: 'pool account cooling down',
      account: slot.account.id,
      reason,
      until: new Date(slot.cooldownUntil).toISOString(),
    });
  }

  #onRefreshFailure(slot: Slot, e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    slot.account.stats.failures++;
    slot.account.stats.lastError = message.slice(0, 300);
    slot.account.stats.lastErrorAt = new Date().toISOString();
    if (e instanceof RefreshTokenInvalidError) {
      this.#disableInvalidRefresh(slot, e);
      return;
    }
    this.#cool(slot, Date.now() + COOLDOWN.refreshFailedMs, 'token refresh failed');
    this.#store.scheduleSave();
  }

  #noAccountError(skip: ReadonlySet<string>, model?: string): ProviderError {
    const now = Date.now();
    const enabled = [...this.#slots.values()].filter((s) => s.account.enabled);
    if (model && enabled.length > 0 && !enabled.some((s) => offers(s, model))) {
      return new ProviderError({ kind: 'model_unavailable', model }, '');
    }
    // Only hard cooldowns (credential) and quota-disabled accounts can leave nothing in
    // rotation; answer 429 with the earliest time one of them comes back.
    let soonest = Number.POSITIVE_INFINITY;
    for (const s of this.#slots.values()) {
      if (!offers(s, model) || skip.has(s.account.id)) continue;
      if (s.account.enabled) {
        if (s.cooldownUntil > now) soonest = Math.min(soonest, s.cooldownUntil);
        continue;
      }
      const at = Date.parse(s.account.autoEnableAt ?? '');
      if (at > now) soonest = Math.min(soonest, at);
    }
    if (Number.isFinite(soonest)) {
      return new ProviderError(
        { kind: 'rate_limited', status: 429, retryAfterSeconds: Math.ceil((soonest - now) / 1000) },
        '',
        'no pool account is usable right now',
      );
    }
    return new ProviderError({ kind: 'transient', status: 503 }, '', 'no usable pool account');
  }

  #makeSlot(account: StoredAccount, persistence: CredentialPersistence): Slot {
    // An imported credential and an API key both arrive without a profileArn; discover it on
    // the first call. Device logins resolve theirs while logging in. A social account has one
    // fixed shared ARN and must never reach discovery (`socialProfile`).
    const discoverProfile = account.source === 'import' || account.source === 'api-key';
    const resolveProfileArn =
      account.source === 'social'
        ? async () => socialProfile()
        : discoverProfile
          ? (token: string, http: EgressHttp) =>
              resolveImportedProfile(token, account.startUrl, http)
          : undefined;
    return {
      account,
      manager: new SingleTokenManager(
        this.#config,
        account.credentials,
        persistence,
        () => account.egress,
        resolveProfileArn,
      ),
      cooldownUntil: 0,
      lastPickedAt: 0,
      inflight: 0,
      hold: newHold(),
      modelHolds: new Map(),
      estimateCheckAt: 0,
      quotaRetryStrikes: 0,
    };
  }

  #storePersistence(id: string): CredentialPersistence {
    const self: CredentialPersistence = {
      save: (credentials) => {
        const account = this.#store.get(id);
        if (!account) return;
        account.credentials = { ...credentials };
        this.#store.saveNow();
      },
      // A pool account has no external writer, so a re-read never yields a newer credential.
      reload: () => undefined,
    };
    return self;
  }

  #attachKiroCli(loaded: LoadedCredentials): void {
    let account = this.#store.get(KIRO_CLI_ACCOUNT_ID);
    if (!account) {
      account = {
        id: KIRO_CLI_ACCOUNT_ID,
        name: 'kiro-cli (SQLite)',
        enabled: true,
        createdAt: new Date().toISOString(),
        source: 'kiro-cli',
        credentials: {},
        stats: emptyStats(),
        audit: emptyAudit(),
      };
      this.#store.add(account);
    }
    const cliAccount = account;
    const slot: Slot = {
      account: cliAccount,
      manager: new SingleTokenManager(
        this.#config,
        loaded.credentials,
        sqlitePersistence(loaded.source),
        () => cliAccount.egress,
      ),
      cooldownUntil: 0,
      lastPickedAt: 0,
      inflight: 0,
      hold: newHold(),
      modelHolds: new Map(),
      estimateCheckAt: 0,
      quotaRetryStrikes: 0,
    };
    this.#slots.set(KIRO_CLI_ACCOUNT_ID, slot);
  }
}
