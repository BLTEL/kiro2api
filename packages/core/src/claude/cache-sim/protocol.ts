/**
 * Anthropic prompt-cache wire rules for the downstream cache simulation (issue #4).
 *
 * The simulation shows downstream clients the cache split Anthropic would report for the
 * `cache_control` markers they sent. It is separate from the gateway's exact upstream
 * accounting (`kiro/prompt-cache.ts`, `kiro/prompt-tokens.ts`); neither reads nor writes the
 * other. This module holds the rules that do not depend on a request's layout; `profile.ts`
 * applies them to a request body.
 *
 * Rules (Anthropic prompt-caching docs):
 * - A marker is `{type: 'ephemeral'}` with an optional `ttl` of `'5m'` (the default) or `'1h'`.
 *   Anything else is a request Anthropic rejects; the simulation skips such a request instead of
 *   answering 400 for it.
 * - Any content block may carry a marker, blocks nested in a `tool_result`'s content included.
 *   A nested marker counts toward the limit and is validated like any other; it sits at the
 *   position of its `tool_result`, after the markers nested before it and before the
 *   `tool_result`'s own. Where it sits is inferred; the docs do not say.
 * - A system block holding only Claude Code's billing line has no position (`profile.ts`), but a
 *   marker on it is validated and counted like any other and sits at the position right before
 *   it; with no position before it, it is counted and never written. Inferred; the docs do not
 *   say.
 * - At most {@link MAX_CACHE_BREAKPOINTS} breakpoints. The top-level `cache_control` (automatic
 *   caching) lands on the last block that can carry a marker and takes one slot. When that block
 *   already has an explicit marker of its own with the same TTL, the top-level one is a no-op; a
 *   different TTL there is rejected. Only the block's own marker merges with it, not one nested
 *   in it or moved onto its position.
 * - Longer TTLs come first: in prompt order, no 1h breakpoint after a 5m one.
 * - Thinking, redacted thinking and empty text blocks cannot carry a marker.
 * - Each breakpoint walks back at most {@link CACHE_LOOKBACK_POSITIONS} positions to find an
 *   earlier entry (the breakpoint's own position is step 0). A run of consecutive `tool_use`
 *   blocks counts as one position, and so does a run of consecutive `tool_result` blocks; this
 *   follows Anthropic's docs, the reference implementation counts every block.
 * - A prefix shorter than the model's minimum ({@link minCacheableTokens}) is never cached.
 */

export type CacheTtl = '5m' | '1h';

export const MAX_CACHE_BREAKPOINTS = 4;

export const CACHE_LOOKBACK_POSITIONS = 20;

/** Claude Code's per-request billing line at the start of `system`; not part of the cached prompt. */
export const BILLING_HEADER_PREFIX = 'x-anthropic-billing-header:';

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

export type CacheControlParse =
  | { readonly kind: 'none' }
  | { readonly kind: 'marker'; readonly ttl: CacheTtl }
  | { readonly kind: 'invalid' };

/** One `cache_control` value. `undefined` and `null` mean the block has no marker. */
export function parseCacheControl(value: unknown): CacheControlParse {
  if (value === undefined || value === null) return { kind: 'none' };
  if (typeof value !== 'object' || Array.isArray(value)) return { kind: 'invalid' };
  const { type, ttl } = value as { type?: unknown; ttl?: unknown };
  if (type !== 'ephemeral') return { kind: 'invalid' };
  if (ttl === undefined) return { kind: 'marker', ttl: '5m' };
  if (ttl === '5m' || ttl === '1h') return { kind: 'marker', ttl };
  return { kind: 'invalid' };
}

/** Whether a content block may carry a marker (and be the target of the top-level one). */
export function canCarryMarker(block: Readonly<Record<string, unknown>>): boolean {
  if (block.type === 'thinking' || block.type === 'redacted_thinking') return false;
  if (block.type === 'text') return typeof block.text === 'string' && block.text !== '';
  return true;
}

/**
 * A block without its marker, for hashing: a marker moving from one request to the next does
 * not change the prompt. Blocks nested in a `tool_result` lose theirs too (they still count as
 * breakpoints, see `profile.ts`).
 */
export function withoutCacheControl(
  block: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block)) {
    if (key !== 'cache_control') copy[key] = value;
  }
  if (copy.type === 'tool_result' && Array.isArray(copy.content)) {
    copy.content = copy.content.map((part: unknown) =>
      part !== null && typeof part === 'object' && !Array.isArray(part)
        ? withoutCacheControl(part as Record<string, unknown>)
        : part,
    );
  }
  return copy;
}

// ---------------------------------------------------------------------------
// Breakpoint sets
// ---------------------------------------------------------------------------

/** A breakpoint at a position of the prefix chain (see `profile.ts`). */
export interface CacheBreakpoint {
  readonly position: number;
  readonly ttl: CacheTtl;
}

/**
 * A marker as the request wrote it. `own`: carried by the block at `position` itself, not nested
 * in that `tool_result` nor moved there from a billing-only system block. `position` -1: before
 * every position (counted and validated, never written).
 */
export interface RequestMarker extends CacheBreakpoint {
  readonly own: boolean;
}

export type BreakpointRejection = 'too_many_breakpoints' | 'ttl_order' | 'ttl_conflict';

export type BreakpointResolution =
  | { readonly kind: 'ok'; readonly breakpoints: readonly CacheBreakpoint[] }
  | { readonly kind: 'rejected'; readonly reason: BreakpointRejection };

/**
 * The request's breakpoint set, before the simulation's own n-1 and threshold rules. A position
 * may appear more than once (a `tool_result` with nested markers).
 *
 * `explicit` are the block markers in prompt order. `automatic` is the top-level marker placed on
 * its target position, or undefined when there is none or no block can carry it.
 */
export function resolveBreakpoints(
  explicit: readonly RequestMarker[],
  automatic: CacheBreakpoint | undefined,
): BreakpointResolution {
  let all: CacheBreakpoint[] = explicit.map(({ position, ttl }) => ({ position, ttl }));
  if (automatic !== undefined) {
    const own = explicit.find((m) => m.position === automatic.position && m.own);
    if (own === undefined) {
      // Stable sort: after any nested markers at the same position.
      all = [...all, automatic].sort((a, b) => a.position - b.position);
    } else if (own.ttl !== automatic.ttl) {
      return { kind: 'rejected', reason: 'ttl_conflict' };
    }
  }
  if (all.length > MAX_CACHE_BREAKPOINTS) {
    return { kind: 'rejected', reason: 'too_many_breakpoints' };
  }
  let seenShort = false;
  for (const breakpoint of all) {
    if (breakpoint.ttl === '5m') seenShort = true;
    else if (seenShort) return { kind: 'rejected', reason: 'ttl_order' };
  }
  return { kind: 'ok', breakpoints: all };
}

// ---------------------------------------------------------------------------
// Minimum cacheable prefix
// ---------------------------------------------------------------------------

/** Minimum for a model missing from the table; same as `plugin-derived`. */
export const DEFAULT_MIN_CACHEABLE_TOKENS = 1024;

/**
 * Anthropic's minimum cacheable prefix per model, keyed dash-form. Copy of `MODEL_CACHE_THRESHOLD`
 * in `plugin-derived/src/derive.ts` (core cannot import a plugin); the guard
 * `test/static/cache-sim-threshold-parity.test.ts` keeps the two equal.
 */
export const MIN_CACHEABLE_TOKENS: ReadonlyMap<string, number> = new Map([
  ['claude-haiku-4-5', 4096],
  ['claude-sonnet-4-5', 1024],
  ['claude-opus-4-5', 4096],
  ['claude-haiku-5-5', 512],
  ['claude-sonnet-4-6', 1024],
  ['claude-sonnet-5', 1024],
  ['claude-sonnet-5-5', 512],
  ['claude-opus-4-6', 4096],
  ['claude-opus-4-7', 2048],
  ['claude-opus-4-8', 1024],
  ['claude-opus-5', 512],
  ['claude-opus-5-5', 512],
]);

/** {@link MIN_CACHEABLE_TOKENS} key of an upstream model id (`mapModel` output, dot-form). */
export function cacheThresholdKey(upstreamModel: string): string {
  return upstreamModel.replace(/(?<=\w)\.(?=\w)/g, '-');
}

/** Minimum cacheable prefix of an upstream model id (`mapModel` output, dot-form). */
export function minCacheableTokens(upstreamModel: string): number {
  return MIN_CACHEABLE_TOKENS.get(cacheThresholdKey(upstreamModel)) ?? DEFAULT_MIN_CACHEABLE_TOKENS;
}
