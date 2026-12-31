/**
 * Ledger, freeze and commit of the downstream cache simulation (issue #4).
 *
 * `profile.ts` says what a request *could* cache; this module remembers what earlier requests
 * *did* cache and turns the two into the usage split downstream sees. It is separate from the
 * gateway's exact upstream accounting (`kiro/prompt-cache.ts`, `kiro/prompt-tokens.ts`): neither
 * reads nor writes the other, the exact numbers stay in the request log and pay for the account,
 * the simulated ones go on the wire and bill the client. Off by default
 * (`KIRO2CLAUDE_CACHE_SIM`); with it off nothing here runs and the wire is byte-identical.
 *
 * Ledger: one entry per cached prefix, keyed by `sha256(version, scope, prefixHash)` — content
 * never reaches it, only a hash, a token count and an expiry. `scope` keeps client keys apart
 * (`cacheSimScope`), and the version tag in the key retires every entry at once when the way
 * requests are scoped changes.
 *
 * Lifetime: `max(the marker's TTL, KIRO2CLAUDE_CACHE_SIM_TTL_FLOOR_S)`, renewed on every hit
 * (Anthropic renews a read entry too). Over `maxEntries`, the entries hit longest ago go first.
 *
 * Freeze and commit: a request looks the ledger up once, read-only, before it is dispatched
 * ({@link buildCacheSimSnapshot}); the snapshot it gets is what every wire field of that request
 * is computed from, so an empty-stream retry cannot change the numbers mid-flight. Only a
 * request that completed in full writes and renews ({@link commitCacheSimSnapshot}, idempotent):
 * a failure, a disconnect or an empty stream leaves the ledger as it was, because the client was
 * not billed for a prompt it never got an answer to.
 *
 * File: hashes, counts and expiries only. Written atomically (temp file + rename) with
 * owner-only permissions, every {@link SAVE_INTERVAL_MS} and once at shutdown; expired entries
 * are dropped on load. A file that cannot be read is renamed aside and the gateway starts with
 * an empty ledger — a corrupt ledger costs a few cold requests, refusing to boot costs the
 * service.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CACHE_SIM_MAX_ENTRIES,
  DEFAULT_CACHE_SIM_READ_RATIO,
  DEFAULT_CACHE_SIM_TTL_FLOOR_S,
} from '../../model/schemas/config-schema.js';
import { getLogger } from '../../shared/logger.js';
import { getRequestContext, type RequestContext } from '../../shared/request-context.js';
import {
  buildCacheSimProfile,
  type CacheHit,
  type CacheSimProfile,
  type CacheSimSkipReason,
  type CacheSplit,
  cacheSplit,
  checkCacheSimModel,
  findCacheHit,
} from './profile.js';
import type { CacheTtl } from './protocol.js';

/** Bump when the scoping or the key layout changes, so every old entry stops matching. */
const SCOPE_VERSION = 'v1';

const SAVE_INTERVAL_MS = 60_000;

const TTL_SECONDS: Record<CacheTtl, number> = { '5m': 300, '1h': 3600 };

/** Cache writes split by the TTL their breakpoint declared, as Anthropic reports them. */
export interface CacheWriteByTtl {
  readonly ephemeral5m: number;
  readonly ephemeral1h: number;
}

/** What one request's lookup found, frozen before the request is dispatched. */
export interface CacheSimSnapshot {
  readonly scope: string;
  readonly profile: CacheSimProfile;
  readonly hit: CacheHit | undefined;
  /** The split in profile tokens; rescaled to the gateway's prompt total by {@link scaleCacheSimSplit}. */
  readonly split: CacheSplit;
  /** `profile.totalTokens`: the denominator of the rescale. */
  readonly profileTotal: number;
  readonly writeByTtl: CacheWriteByTtl;
  /** Ledger keys this request writes when it succeeds, with the lifetime each gets. */
  readonly entryKeys: readonly string[];
}

/** The simulated usage of one request, in the units the wire reports. */
export interface CacheSimUsage {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly cacheCreation: CacheWriteByTtl;
}

/** See `Config.cacheSimMode`. */
export type CacheSimMode = 'off' | 'prefix' | 'fixed_ratio';

export interface CacheSimOptions {
  mode: CacheSimMode;
  /** `fixed_ratio`: share of the prompt past `input_tokens` reported as a cache read. */
  readRatio?: number;
  /** `prefix`: lower bound on an entry's lifetime, seconds (0 = honour what the client declared). */
  ttlFloorS?: number;
  /** `prefix` only. */
  maxEntries?: number;
  /** `prefix`: where the ledger is persisted; unset = memory only. */
  file?: string;
}

interface LedgerEntry {
  /** `cumulativeTokens` of the cached prefix. */
  tokens: number;
  expiresAt: number;
  /** Lifetime to grant on a hit; the entry renews to its own TTL, not the reader's. */
  ttlMs: number;
  lastHitAt: number;
}

interface StoredEntry {
  key: string;
  tokens: number;
  expiresAt: number;
  ttlMs: number;
  lastHitAt: number;
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let mode: CacheSimMode = 'off';
let readRatio = DEFAULT_CACHE_SIM_READ_RATIO;
let ttlFloorMs = DEFAULT_CACHE_SIM_TTL_FLOOR_S * 1000;
let maxEntries = DEFAULT_CACHE_SIM_MAX_ENTRIES;
let ledgerFile: string | undefined;
let ledger = new Map<string, LedgerEntry>();
let dirty = false;
let saveTimer: NodeJS.Timeout | undefined;
/** Snapshots already committed; a second commit of the same request must not renew anything. */
const committed = new WeakSet<CacheSimSnapshot>();
/** Test-only clock offset (`__testing__.advance`); 0 in production. */
let clockOffsetMs = 0;

function now(): number {
  return Date.now() + clockOffsetMs;
}

// 故意不导出「当前是什么模式」的访问器:调用方真正要问的永远是「**这个请求**要不要模拟」,
// 那是每请求的事实,只能从 `freezeCacheSim` 的 `simulate` 读(见 `CacheSimFreeze`)。
// 导出模式访问器的那一版,正是靠它让 fixed_ratio 漏到了 Claude 路由上的 GPT 请求。

/** The ledger scope of a request: its client key, or the system key's shared one. */
export function cacheSimScope(clientKeyId: string | undefined): string {
  return clientKeyId === undefined ? 'system' : `client-key:${clientKeyId}`;
}

function entryKey(scope: string, prefixHash: string, version = SCOPE_VERSION): string {
  return createHash('sha256')
    .update(version)
    .update('\u0000')
    .update(scope)
    .update('\u0000')
    .update(prefixHash)
    .digest('base64url');
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/** Moves a file the ledger cannot use aside, so the cause survives the restart. */
function setAside(file: string, reason: string): void {
  const kept = `${file}.corrupt-${now()}`;
  try {
    fs.renameSync(file, kept);
  } catch (e) {
    getLogger().warn({
      msg: 'cache simulation ledger could not be set aside',
      file,
      error: String(e),
    });
    return;
  }
  getLogger().warn({
    msg: 'cache simulation ledger unusable — starting empty, old file kept',
    file,
    kept_as: kept,
    error: reason,
  });
}

function load(file: string): void {
  if (!fs.existsSync(file)) return;
  let entries: unknown;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as { entries?: unknown };
    entries = raw?.entries;
    if (!Array.isArray(entries)) throw new Error('no "entries" array');
  } catch (e) {
    setAside(file, String(e));
    return;
  }
  const at = now();
  let dropped = 0;
  for (const raw of entries as StoredEntry[]) {
    if (
      typeof raw?.key !== 'string' ||
      typeof raw.tokens !== 'number' ||
      typeof raw.expiresAt !== 'number'
    ) {
      dropped++;
      continue;
    }
    // Expired while the gateway was down: Anthropic would not have it either.
    if (raw.expiresAt <= at) {
      dropped++;
      continue;
    }
    ledger.set(raw.key, {
      tokens: raw.tokens,
      expiresAt: raw.expiresAt,
      ttlMs: typeof raw.ttlMs === 'number' ? raw.ttlMs : ttlFloorMs,
      lastHitAt: typeof raw.lastHitAt === 'number' ? raw.lastHitAt : at,
    });
  }
  getLogger().info({
    msg: 'cache simulation ledger loaded',
    file,
    entries: ledger.size,
    dropped_entries: dropped,
  });
}

function save(): void {
  if (!ledgerFile || !dirty) return;
  const file = ledgerFile;
  const entries: StoredEntry[] = [];
  for (const [key, entry] of ledger) {
    entries.push({
      key,
      tokens: entry.tokens,
      expiresAt: entry.expiresAt,
      ttlMs: entry.ttlMs,
      lastHitAt: entry.lastHitAt,
    });
  }
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, entries })}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    dirty = false;
  } catch (e) {
    getLogger().warn({
      msg: 'cache simulation ledger write failed',
      file,
      error: String(e),
    });
  }
}

/**
 * Starts the simulation (once, at startup). In mode `off` nothing is read, written or
 * computed from here on, so the wire is exactly what it was before the simulation existed.
 */
export function initCacheSim(options: CacheSimOptions): void {
  closeCacheSim();
  mode = options.mode;
  if (mode === 'off') return;
  readRatio = Math.min(Math.max(options.readRatio ?? DEFAULT_CACHE_SIM_READ_RATIO, 0), 1);
  if (mode === 'fixed_ratio') return; // No ledger: nothing is read, written or kept.
  ttlFloorMs = Math.max(0, options.ttlFloorS ?? DEFAULT_CACHE_SIM_TTL_FLOOR_S) * 1000;
  maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_CACHE_SIM_MAX_ENTRIES);
  ledgerFile = options.file;
  ledger = new Map();
  dirty = false;
  if (ledgerFile) {
    load(ledgerFile);
    saveTimer = setInterval(save, SAVE_INTERVAL_MS);
    saveTimer.unref();
  }
}

/** Writes the ledger once more and stops (shutdown; also between tests). */
export function closeCacheSim(): void {
  if (saveTimer) {
    clearInterval(saveTimer);
    saveTimer = undefined;
  }
  save();
  mode = 'off';
  ledgerFile = undefined;
  ledger = new Map();
  dirty = false;
}

export function cacheSimLedgerSize(): number {
  return ledger.size;
}

// ---------------------------------------------------------------------------
// Freeze
// ---------------------------------------------------------------------------

function liveEntry(key: string, at: number): LedgerEntry | undefined {
  const entry = ledger.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= at) {
    ledger.delete(key);
    dirty = true;
    return undefined;
  }
  return entry;
}

/** Cache writes of `split`, apportioned to the TTL each breakpoint declared. */
function writesByTtl(profile: CacheSimProfile, read: number): CacheWriteByTtl {
  let ephemeral5m = 0;
  let ephemeral1h = 0;
  let lower = read;
  for (const { position, ttl } of profile.breakpoints) {
    const upper = profile.positions[position]?.cumulativeTokens ?? 0;
    const amount = Math.max(0, upper - lower);
    if (amount === 0) continue;
    if (ttl === '1h') ephemeral1h += amount;
    else ephemeral5m += amount;
    lower = upper;
  }
  return { ephemeral5m, ephemeral1h };
}

/**
 * What freezing a request produced. **`simulate` is the single answer to «does the simulation
 * apply to this request», for both modes.** The wire asks this freeze and nothing else: asking
 * the global mode instead is how `fixed_ratio` once applied itself to GPT requests arriving over
 * the Claude route, which `prefix` never did because its profile rejects a non-Claude model.
 */
export interface CacheSimFreeze {
  /** Whether this request's usage is simulated at all. False = the gateway's own accounting. */
  readonly simulate: boolean;
  /** Only `prefix` produces one; `fixed_ratio` needs no lookup and leaves it undefined. */
  readonly snapshot: CacheSimSnapshot | undefined;
  /**
   * The request log's `cache_sim` column: the mode that applied (`prefix` / `fixed_ratio`), or
   * why this request is not simulated after all (`unsupported_model` for GPT, and under
   * `prefix` also the profile's other reasons).
   */
  readonly reason: CacheSimMode | CacheSimSkipReason;
}

/**
 * This request's lookup, frozen. Read-only: nothing is renewed and nothing is written, so a
 * request that fails leaves no trace and a retry of the same request sees the same numbers.
 * Call it once per request, before dispatch; `undefined` in mode `off`.
 *
 * Both modes first pass the model gate ({@link checkCacheSimModel}, the same one
 * `buildCacheSimProfile` uses). `fixed_ratio` stops there — it needs no profile and no ledger —
 * while `prefix` goes on to build the profile and look its prefixes up.
 */
export function freezeCacheSim(body: unknown, scope: string): CacheSimFreeze | undefined {
  if (mode === 'off') return undefined;
  const check = checkCacheSimModel(body);
  if (check.kind === 'skip') {
    return { simulate: false, snapshot: undefined, reason: check.reason };
  }
  // fixed_ratio 只用总量:不解析请求体、不查账本,所以没有快照可冻。
  if (mode === 'fixed_ratio') return { simulate: true, snapshot: undefined, reason: 'fixed_ratio' };
  const plan = buildCacheSimProfile(body);
  if (plan.kind !== 'simulate') {
    return { simulate: false, snapshot: undefined, reason: plan.reason };
  }
  const { profile } = plan;
  const at = now();
  const hit = findCacheHit(
    profile,
    (prefixHash) => liveEntry(entryKey(scope, prefixHash), at) !== undefined,
  );
  const split = cacheSplit(profile, hit);
  return {
    simulate: true,
    reason: 'prefix',
    snapshot: {
      scope,
      profile,
      hit,
      split,
      profileTotal: profile.totalTokens,
      writeByTtl: writesByTtl(profile, split.cacheReadTokens),
      entryKeys: profile.breakpoints.map(({ position }) =>
        entryKey(scope, profile.positions[position]?.prefixHash ?? ''),
      ),
    },
  };
}

/** {@link freezeCacheSim} when only the snapshot matters (tests). */
export function buildCacheSimSnapshot(body: unknown, scope: string): CacheSimSnapshot | undefined {
  return freezeCacheSim(body, scope)?.snapshot;
}

/**
 * Per-request state, off the request context: `shared/` sits below `claude/` in the dependency
 * order, so `RequestContext` cannot name a type from here. Keyed on the context object, which
 * AsyncLocalStorage already carries through the whole request, so nothing has to be threaded
 * through the handler signatures.
 */
const perRequest = new WeakMap<RequestContext, CacheSimFreeze>();

/**
 * Freezes this request's lookup and keeps it on the request context, for the handler to call
 * once before dispatch. Returns what the wire and the request log then read via
 * {@link requestCacheSim}; calling it twice keeps the first freeze (an empty-stream retry must
 * not shift the numbers mid-request).
 */
export function freezeRequestCacheSim(body: unknown, clientKeyId: string | undefined): void {
  const ctx = getRequestContext();
  if (mode === 'off' || ctx === undefined || perRequest.has(ctx)) return;
  const freeze = freezeCacheSim(body, cacheSimScope(clientKeyId));
  if (freeze) perRequest.set(ctx, freeze);
}

/**
 * This request's freeze, or `undefined` when there is none (mode `off`, or no request context).
 * The wire reads `simulate` from it to decide whether to simulate at all — see
 * {@link CacheSimFreeze}; never re-derive that from the configured mode.
 */
export function requestCacheSimFreeze(): CacheSimFreeze | undefined {
  const ctx = getRequestContext();
  return ctx === undefined ? undefined : perRequest.get(ctx);
}

/** This request's frozen `prefix` lookup; `undefined` under `fixed_ratio` and when not simulated. */
export function requestCacheSim(): CacheSimSnapshot | undefined {
  return requestCacheSimFreeze()?.snapshot;
}

/** The request log's `cache_sim` column: the mode that applied, the skip reason, or unset. */
export function requestCacheSimReason(): string | undefined {
  return requestCacheSimFreeze()?.reason;
}

/** Commits this request's frozen lookup; see {@link commitCacheSimSnapshot} for when to call it. */
export function commitRequestCacheSim(): void {
  commitCacheSimSnapshot(requestCacheSim());
}

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

function evict(): void {
  if (ledger.size <= maxEntries) return;
  // Least recently hit first: an entry nothing has read in a while is the one Anthropic's own
  // cache would have let go of too.
  const order = [...ledger].sort((a, b) => a[1].lastHitAt - b[1].lastHitAt);
  for (const [key] of order) {
    if (ledger.size <= maxEntries) break;
    ledger.delete(key);
  }
  dirty = true;
}

/**
 * Writes this request's breakpoints and renews what it read. Call it only once the request
 * completed in full: a failed, disconnected or empty request bills nothing, so it caches
 * nothing. Idempotent — a second call for the same snapshot does nothing.
 */
export function commitCacheSimSnapshot(snapshot: CacheSimSnapshot | undefined): void {
  if (mode !== 'prefix' || snapshot === undefined || committed.has(snapshot)) return;
  committed.add(snapshot);
  const at = now();
  const { profile } = snapshot;

  if (snapshot.hit !== undefined) {
    const entry = liveEntry(entryKey(snapshot.scope, snapshot.hit.prefixHash), at);
    // Anthropic renews a cache entry when it is read, so a live conversation never goes cold.
    if (entry) {
      entry.expiresAt = at + entry.ttlMs;
      entry.lastHitAt = at;
      dirty = true;
    }
  }

  for (const [index, { position, ttl }] of profile.breakpoints.entries()) {
    const key = snapshot.entryKeys[index];
    const prefix = profile.positions[position];
    if (key === undefined || prefix === undefined) continue;
    const ttlMs = Math.max(TTL_SECONDS[ttl] * 1000, ttlFloorMs);
    const existing = ledger.get(key);
    ledger.set(key, {
      tokens: prefix.cumulativeTokens,
      expiresAt: at + ttlMs,
      ttlMs,
      lastHitAt: existing?.lastHitAt ?? at,
    });
    dirty = true;
  }
  evict();
}

// ---------------------------------------------------------------------------
// Wire numbers
// ---------------------------------------------------------------------------

/**
 * The snapshot's split applied to the gateway's own prompt total: the simulation decides the
 * *proportions*, the gateway's accounting decides the *size*, so the three fields always sum to
 * the prompt the request actually sent.
 *
 * `input_tokens` rounds up and sits in `[1, total]` (this turn's new input is never free, and
 * Anthropic never reports 0), the read rounds to nearest, the write takes the remainder. A field
 * the snapshot has as zero stays zero and one it has as non-zero stays non-zero, whatever the
 * total: Claude Code keeps the `message_start` value for any field the closing `message_delta`
 * reports as 0, so the two must agree on *which* fields are zero (PITFALLS「上游 prompt 缓存与本地记账」).
 */
export function scaleCacheSimSplit(snapshot: CacheSimSnapshot, total: number): CacheSimUsage {
  const zero = { ephemeral5m: 0, ephemeral1h: 0 };
  if (!(total > 0)) {
    return { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheCreation: zero };
  }
  const { split, profileTotal } = snapshot;
  if (!(profileTotal > 0)) {
    // Nothing to take proportions of; the whole prompt is this turn's input.
    return { inputTokens: total, cacheReadTokens: 0, cacheWriteTokens: 0, cacheCreation: zero };
  }

  // This turn's new input first: it is never free, and Anthropic never reports 0 for it.
  const inputTokens = Math.min(
    Math.max(Math.ceil((total * split.inputTokens) / profileTotal), 1),
    total,
  );
  const room = total - inputTokens;
  // The rest is split between read and write *within itself*, never against `profileTotal`:
  // the rounding residue then lands on a field the snapshot already has, instead of conjuring a
  // write onto a request that read everything (which `message_start` and `message_delta` would
  // disagree about once the two totals differ).
  let cacheReadTokens: number;
  if (split.cacheReadTokens === 0) cacheReadTokens = 0;
  else if (split.cacheWriteTokens === 0) cacheReadTokens = room;
  else {
    const cached = split.cacheReadTokens + split.cacheWriteTokens;
    cacheReadTokens = Math.min(
      Math.max(Math.round((room * split.cacheReadTokens) / cached), 1),
      Math.max(room - 1, 0),
    );
  }
  const cacheWriteTokens = room - cacheReadTokens;

  const byTtl = snapshot.writeByTtl;
  const writeTotal = byTtl.ephemeral5m + byTtl.ephemeral1h;
  const ephemeral1h =
    writeTotal > 0 ? Math.round((cacheWriteTokens * byTtl.ephemeral1h) / writeTotal) : 0;
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheCreation: {
      ephemeral1h: Math.min(ephemeral1h, cacheWriteTokens),
      ephemeral5m: cacheWriteTokens - Math.min(ephemeral1h, cacheWriteTokens),
    },
  };
}

/**
 * The `fixed_ratio` mode's usage for a prompt of `total` tokens, or `undefined` in any other
 * mode. No ledger, no `cache_control`, no prefix hashes: the prompt is simply apportioned.
 *
 * ★ Says nothing about whether *this request* should be simulated — it cannot, it never sees the
 * request. Only call it for a request whose freeze said `simulate` ({@link CacheSimFreeze});
 * calling it off the global mode applies it to GPT requests on the Claude route.
 *
 * `input_tokens` is 2 — the reference implementation's value, and two is what Anthropic charges
 * as fresh input on a turn that read everything else from cache. Below that the whole prompt is
 * input: a prompt of 1 token has nothing to have cached. The rest splits by `readRatio`, the
 * read rounding down so the remainder lands on the write, and the three fields sum to `total`.
 *
 * **Every write is reported as 5m, never 1h.** Downstream prices a 1h write higher, and these
 * numbers are synthesized, not measured — claiming the pricier tier would overcharge for a
 * lifetime nothing here actually honours.
 *
 * ★ What this reports has nothing to do with the upstream's real cache. The margin is the
 * request log's own columns against the credits, never these numbers.
 */
export function fixedRatioUsage(total: number): CacheSimUsage | undefined {
  if (mode !== 'fixed_ratio') return undefined;
  const zero = { ephemeral5m: 0, ephemeral1h: 0 };
  const inputTokens = Math.min(Math.max(Math.trunc(total), 0), FIXED_RATIO_INPUT_TOKENS);
  const rest = Math.max(Math.trunc(total) - inputTokens, 0);
  const cacheReadTokens = Math.floor(rest * readRatio);
  const cacheWriteTokens = rest - cacheReadTokens;
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheCreation: { ...zero, ephemeral5m: cacheWriteTokens },
  };
}

/** `fixed_ratio` 恒定的 `input_tokens`(参考实现的取值)。 */
const FIXED_RATIO_INPUT_TOKENS = 2;

export const __testing__ = {
  entryKey,
  hasEntry: (key: string): boolean => ledger.has(key),
  advance: (ms: number): void => {
    clockOffsetMs += ms;
  },
  planReason: (body: unknown) => freezeCacheSim(body, 'system')?.reason,
};
