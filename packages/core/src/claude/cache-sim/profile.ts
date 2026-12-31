/**
 * Prefix hash chain of a Claude Messages request, for the downstream cache simulation (issue #4).
 * Pure functions; the ledger, freezing and commit live elsewhere and only consume the result.
 *
 * Input is the raw inbound body (`unknown`): the schema transform drops the top-level
 * `cache_control` and `preprocessSystem` keeps only system text, so the markers must be read
 * before either runs. Parsing is defensive and nothing here throws on a malformed body; a body
 * the simulation cannot use (including one nested too deeply to serialize) comes back as
 * `{kind: 'skip', reason}`.
 *
 * Positions, in prompt order (Anthropic renders tools → system → messages):
 *   tool      one per tool definition
 *   system    one per system block (a string is one block). A leading `x-anthropic-billing-header:`
 *             line is left out; a block holding only that line adds no position, and a marker on
 *             it moves to the position before it (`protocol.ts`; inferred, the docs do not say)
 *   context   one: `thinking`, `output_config.effort`, `tool_choice`, whether any image is
 *             present. After tools and system, so changing it keeps their hashes and changes every
 *             message position (Anthropic's invalidation tiers). 0 tokens.
 *   block     one per content block of each message (string content is one text block)
 * The top-level `cache_control` targets an existing position and adds none.
 *
 * Hash: SHA-256 over a version tag, the upstream model id (`mapModel`), then each position's
 * signature, every piece prefixed with its byte length (u32 BE). `prefixHash` of position i covers
 * positions 0..i. A signature is the sorted-key JSON (`pythonJson`) of the position's kind, the
 * message role for blocks, and the value without `cache_control`, so key order and marker
 * placement never change a hash.
 *
 * Tokens: estimated per position with the Claude tokenizer (`claudeContentTokens`, the ctok port
 * the exact upstream count is built on); images by vision patches, replayed thinking by its
 * signature. The simulation uses them for split ratios and the minimum-prefix check only.
 *
 * `breakpoints` are the positions a successful request may write, ascending:
 *   1. the request's markers, validated by `protocol.ts`; an invalid set skips the request;
 *   2. n-1: a breakpoint on the last message with content moves to the last position before
 *      that message, so this turn's new input stays `input`; when no earlier message has blocks
 *      it is dropped. "With content" (`hasPromptContent`): a `role: "system"` message needs
 *      non-empty text, the converter's rule for dropping one (`systemMessageText`); any other
 *      message needs a block that is not an empty text block. So a trailing `content: ''`,
 *      `[]` or `[{type:'text',text:''}]` never shields this turn's input;
 *   3. merged per position, the longer TTL winning;
 *   4. dropped where the cumulative tokens are below the model's minimum.
 * Lookups (`findCacheHit`) walk back from the same positions, so a read never reaches into the
 * last message either.
 *
 * Lookback counting: the hash chain keeps one position per block, but the 20-position walk counts
 * a run of consecutive `tool_use` blocks as one step, and a run of consecutive `tool_result`
 * blocks as one step (`lookbackIndex`). This follows Anthropic's prompt-caching docs; the
 * reference implementation counts every block. Counting per block, a Claude Code turn with more
 * than about 10 parallel calls would push the previous turn's entry out of the window.
 */

import { createHash, type Hash } from 'node:crypto';
import { imagePatches, imageSize, pythonJson } from '../../kiro/prompt-tokens.js';
import { hiddenReasoningTokens } from '../../token.js';
import { claudeContentTokens } from '../../tokenizer/claude/index.js';
import { mapModel, systemMessageText } from '../converter.js';
import {
  BILLING_HEADER_PREFIX,
  type BreakpointRejection,
  CACHE_LOOKBACK_POSITIONS,
  type CacheBreakpoint,
  type CacheTtl,
  canCarryMarker,
  minCacheableTokens,
  parseCacheControl,
  type RequestMarker,
  resolveBreakpoints,
  withoutCacheControl,
} from './protocol.js';

export type CachePositionKind = 'tool' | 'system' | 'context' | 'block';

export interface CachePosition {
  readonly kind: CachePositionKind;
  /** Index into `messages` for a `block` position; undefined for the others. */
  readonly messageIndex: number | undefined;
  /** Estimated tokens of this position alone. */
  readonly tokens: number;
  /** Estimated tokens of positions 0..i. */
  readonly cumulativeTokens: number;
  /** Hash of the prefix through this position: the ledger key. */
  readonly prefixHash: string;
  /**
   * Step number for the lookback window. Consecutive `tool_use` blocks share one, as do
   * consecutive `tool_result` blocks; every other position has its own. Ascending.
   */
  readonly lookbackIndex: number;
}

export interface CacheSimProfile {
  /** Upstream model id; part of every hash. */
  readonly model: string;
  readonly minCacheableTokens: number;
  readonly positions: readonly CachePosition[];
  /** `cumulativeTokens` of the last position (0 when there are none). */
  readonly totalTokens: number;
  /** Positions this request may write once it succeeds, ascending, unique. */
  readonly breakpoints: readonly CacheBreakpoint[];
}

export type CacheSimSkipReason =
  | 'invalid_body'
  | 'unsupported_model'
  | 'invalid_cache_control'
  | 'uncacheable_block'
  | BreakpointRejection;

export type CacheSimPlan =
  | { readonly kind: 'simulate'; readonly profile: CacheSimProfile }
  | { readonly kind: 'skip'; readonly reason: CacheSimSkipReason };

/** The longest cached prefix a request can read. */
export interface CacheHit {
  readonly position: number;
  /** `cumulativeTokens` at `position`. */
  readonly tokens: number;
  readonly prefixHash: string;
}

/** A prompt split in profile tokens; the three parts sum to `totalTokens`. */
export interface CacheSplit {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

/** Bump when the signature or hash layout changes, so old ledger entries stop matching. */
const HASH_VERSION = 'cache-sim/1';

/** Stand-in for an image or binary document whose size cannot be read. */
const UNKNOWN_MEDIA_TOKENS = 1600;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Segments: what each position hashes and counts
// ---------------------------------------------------------------------------

/** A marker on a segment; `own` when the segment's block itself carries it (see `RequestMarker`). */
interface SegmentMarker {
  readonly ttl: CacheTtl;
  readonly own: boolean;
}

interface Segment {
  readonly kind: CachePositionKind;
  readonly messageIndex: number | undefined;
  /** Hashed (sorted-key JSON); never carries `cache_control`. */
  readonly signature: Json;
  /**
   * In prompt order: markers nested in a `tool_result` first, then the block's own, then those
   * moved here from billing-only system blocks right after it.
   */
  readonly markers: readonly SegmentMarker[];
  /** Whether the top-level marker may land here. */
  readonly canCarry: boolean;
}

type MarkerScan =
  | { readonly ok: true; readonly markers: readonly SegmentMarker[] }
  | { readonly ok: false; readonly reason: CacheSimSkipReason };

/** One block's marker, validated; `own` as in {@link SegmentMarker}. */
function blockOwnMarker(block: Json, own: boolean): MarkerScan {
  const parsed = parseCacheControl(block.cache_control);
  if (parsed.kind === 'invalid') return { ok: false, reason: 'invalid_cache_control' };
  if (parsed.kind === 'none') return { ok: true, markers: [] };
  if (!canCarryMarker(block)) return { ok: false, reason: 'uncacheable_block' };
  return { ok: true, markers: [{ ttl: parsed.ttl, own }] };
}

/**
 * A content block's markers: those on blocks nested in a `tool_result`'s content, then its own.
 * Any invalid one is the reason the request cannot be simulated.
 */
function blockMarkers(block: Json): MarkerScan {
  const markers: SegmentMarker[] = [];
  if (block.type === 'tool_result' && Array.isArray(block.content)) {
    for (const part of block.content) {
      if (!isRecord(part)) continue;
      const scan = blockOwnMarker(part, false);
      if (!scan.ok) return scan;
      markers.push(...scan.markers);
    }
  }
  const own = blockOwnMarker(block, true);
  if (!own.ok) return own;
  return { ok: true, markers: [...markers, ...own.markers] };
}

/** Whether a (validated) message adds anything to the prompt; rule in the header, n-1. */
function hasPromptContent(message: Json): boolean {
  if (message.role === 'system') return systemMessageText(message.content) !== '';
  if (typeof message.content === 'string') return message.content !== '';
  return (message.content as Json[]).some((block) => block.type !== 'text' || block.text !== '');
}

function containsImage(block: Json): boolean {
  if (block.type === 'image') return true;
  return (
    block.type === 'tool_result' &&
    Array.isArray(block.content) &&
    block.content.some((part: unknown) => isRecord(part) && part.type === 'image')
  );
}

interface CollectedSegments {
  readonly segments: readonly Segment[];
  /** Markers with no position before them (billing-only system blocks first in the prompt). */
  readonly leading: readonly SegmentMarker[];
}

function collectSegments(body: Json): CollectedSegments | CacheSimSkipReason {
  const segments: Segment[] = [];
  const leading: SegmentMarker[] = [];

  const tools = body.tools ?? [];
  if (!Array.isArray(tools)) return 'invalid_body';
  for (const tool of tools) {
    if (!isRecord(tool)) return 'invalid_body';
    const scan = blockOwnMarker(tool, true);
    if (!scan.ok) return scan.reason;
    segments.push({
      kind: 'tool',
      messageIndex: undefined,
      signature: { k: 'tool', v: withoutCacheControl(tool) },
      markers: scan.markers,
      canCarry: true,
    });
  }

  const system = body.system;
  let systemBlocks: unknown[];
  if (system === undefined || system === null || system === '') systemBlocks = [];
  else if (typeof system === 'string') systemBlocks = [{ type: 'text', text: system }];
  else if (Array.isArray(system)) systemBlocks = system;
  else return 'invalid_body';
  for (const raw of systemBlocks) {
    if (!isRecord(raw)) return 'invalid_body';
    let block = raw;
    if (typeof raw.text === 'string' && raw.text.startsWith(BILLING_HEADER_PREFIX)) {
      // Drop the billing line only; a block holding nothing else adds no position.
      const newline = raw.text.indexOf('\n');
      const rest = newline < 0 ? '' : raw.text.slice(newline + 1);
      if (rest === '') {
        // Its marker still counts (header, inferred): validated here, moved to the position
        // before it, or with none there kept as leading (counted, never written).
        const scan = blockOwnMarker(raw, true);
        if (!scan.ok) return scan.reason;
        const moved = scan.markers.map(({ ttl }) => ({ ttl, own: false }));
        const previous = segments.at(-1);
        if (previous === undefined) leading.push(...moved);
        else
          segments[segments.length - 1] = { ...previous, markers: [...previous.markers, ...moved] };
        continue;
      }
      block = { ...raw, text: rest };
    }
    const scan = blockOwnMarker(block, true);
    if (!scan.ok) return scan.reason;
    segments.push({
      kind: 'system',
      messageIndex: undefined,
      signature: { k: 'system', v: withoutCacheControl(block) },
      markers: scan.markers,
      canCarry: canCarryMarker(block),
    });
  }

  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return 'invalid_body';
  const blocks: Segment[] = [];
  let hasImages = false;
  for (const [index, message] of messages.entries()) {
    if (!isRecord(message) || typeof message.role !== 'string') return 'invalid_body';
    const content = message.content;
    let parts: unknown[];
    if (typeof content === 'string') parts = [{ type: 'text', text: content }];
    else if (Array.isArray(content)) parts = content;
    else return 'invalid_body';
    for (const block of parts) {
      if (!isRecord(block)) return 'invalid_body';
      const scan = blockMarkers(block);
      if (!scan.ok) return scan.reason;
      if (containsImage(block)) hasImages = true;
      blocks.push({
        kind: 'block',
        messageIndex: index,
        signature: { k: 'block', r: message.role, v: withoutCacheControl(block) },
        markers: scan.markers,
        canCarry: canCarryMarker(block),
      });
    }
  }

  const outputConfig = isRecord(body.output_config) ? body.output_config : {};
  segments.push({
    kind: 'context',
    messageIndex: undefined,
    signature: {
      k: 'context',
      v: {
        thinking: body.thinking ?? null,
        effort: outputConfig.effort ?? null,
        tool_choice: body.tool_choice ?? null,
        images: hasImages,
      },
    },
    markers: [],
    canCarry: false,
  });
  return { segments: [...segments, ...blocks], leading };
}

// ---------------------------------------------------------------------------
// Token estimates
// ---------------------------------------------------------------------------

function textTokens(text: unknown): number {
  return typeof text === 'string' && text !== '' ? claudeContentTokens(text) : 0;
}

function contentTokens(content: unknown): number {
  if (typeof content === 'string') return textTokens(content);
  if (!Array.isArray(content)) return 0;
  let sum = 0;
  for (const part of content) if (isRecord(part)) sum += blockTokens(part);
  return sum;
}

function imageTokens(source: unknown): number {
  if (!isRecord(source) || source.type !== 'base64' || typeof source.data !== 'string') {
    return UNKNOWN_MEDIA_TOKENS;
  }
  const size = imageSize(Buffer.from(source.data, 'base64'));
  return size && size.width > 0 && size.height > 0
    ? imagePatches(size.width, size.height)
    : UNKNOWN_MEDIA_TOKENS;
}

function documentTokens(source: unknown): number {
  if (isRecord(source) && source.type === 'text') return textTokens(source.data);
  if (isRecord(source) && source.type === 'content') return contentTokens(source.content);
  return UNKNOWN_MEDIA_TOKENS;
}

function blockTokens(block: Json): number {
  switch (block.type) {
    case 'text':
      return textTokens(block.text);
    case 'thinking':
      // The signature carries the full reasoning the model replays; the text is at most a summary.
      return typeof block.signature === 'string' && block.signature !== ''
        ? hiddenReasoningTokens(block.signature)
        : textTokens(block.thinking);
    case 'redacted_thinking':
      return typeof block.data === 'string' ? hiddenReasoningTokens(block.data) : 0;
    case 'tool_use':
    case 'server_tool_use':
      return textTokens(block.name) + textTokens(pythonJson(block.input ?? {}, false));
    case 'tool_result':
      return contentTokens(block.content);
    case 'image':
      return imageTokens(block.source);
    case 'document':
      return documentTokens(block.source);
    default:
      return textTokens(pythonJson(block, true));
  }
}

function segmentTokens(segment: Segment): number {
  const value = segment.signature.v as Json;
  switch (segment.kind) {
    case 'tool':
      return textTokens(pythonJson(value, true));
    case 'system':
      return typeof value.text === 'string'
        ? textTokens(value.text)
        : textTokens(pythonJson(value, true));
    case 'context':
      return 0;
    case 'block':
      return blockTokens(value);
  }
}

/**
 * Token counts by signature digest. Most positions repeat from one turn to the next and the
 * tokenizer costs about 0.25 ms per KB, so a long conversation would otherwise be re-counted on
 * every request. Clearing on overflow keeps memory bounded; results do not depend on it.
 */
const tokenMemo = new Map<string, number>();
const TOKEN_MEMO_MAX = 50_000;

function memoizedTokens(segment: Segment, bytes: Buffer): number {
  const key = createHash('sha256').update(bytes).digest('base64url');
  let tokens = tokenMemo.get(key);
  if (tokens === undefined) {
    tokens = segmentTokens(segment);
    if (tokenMemo.size >= TOKEN_MEMO_MAX) tokenMemo.clear();
    tokenMemo.set(key, tokens);
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

function writePiece(hash: Hash, piece: Buffer): void {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(piece.length, 0);
  hash.update(length);
  hash.update(piece);
}

function skip(reason: CacheSimSkipReason): CacheSimPlan {
  return { kind: 'skip', reason };
}

/**
 * The simulation plan for a raw inbound body. Never throws: serialization and token counting
 * recurse over the JSON, so a body nested deeply enough overflows the stack; that and any other
 * failure skips the request as `invalid_body` (the request itself is unaffected).
 */
export function buildCacheSimProfile(body: unknown): CacheSimPlan {
  try {
    return buildProfile(body);
  } catch {
    return skip('invalid_body');
  }
}

export type CacheSimModelCheck =
  | { readonly kind: 'claude'; readonly model: string }
  | { readonly kind: 'skip'; readonly reason: 'invalid_body' | 'unsupported_model' };

/**
 * Whether the simulation may apply to a request at all, by its model alone — the **single**
 * definition of that question, shared by {@link buildCacheSimProfile} and by the `fixed_ratio`
 * mode, which needs the verdict without paying for a profile (`cache-sim/meter.ts`). A second
 * copy of this predicate is how `fixed_ratio` leaked onto GPT requests that came in over the
 * Claude route.
 *
 * Cheap and total: a string compare over `mapModel`, which returns `undefined` for a name it
 * does not know rather than throwing.
 */
export function checkCacheSimModel(body: unknown): CacheSimModelCheck {
  if (!isRecord(body) || typeof body.model !== 'string') {
    return { kind: 'skip', reason: 'invalid_body' };
  }
  const model = mapModel(body.model);
  // GPT is served over this same route but caches per conversationId, so neither mode's figures
  // describe it (issue #4 非目标).
  if (model === undefined || !model.startsWith('claude-')) {
    return { kind: 'skip', reason: 'unsupported_model' };
  }
  return { kind: 'claude', model };
}

function buildProfile(body: unknown): CacheSimPlan {
  if (!isRecord(body)) return skip('invalid_body');
  const check = checkCacheSimModel(body);
  if (check.kind === 'skip') return skip(check.reason);
  const model = check.model;

  const collected = collectSegments(body);
  if (typeof collected === 'string') return skip(collected);
  const { segments, leading } = collected;
  const top = parseCacheControl(body.cache_control);
  if (top.kind === 'invalid') return skip('invalid_cache_control');

  const explicit: RequestMarker[] = [
    ...leading.map(({ ttl, own }) => ({ position: -1, ttl, own })),
    ...segments.flatMap((segment, position) =>
      segment.markers.map(({ ttl, own }) => ({ position, ttl, own })),
    ),
  ];
  let automatic: CacheBreakpoint | undefined;
  if (top.kind === 'marker') {
    const target = segments.findLastIndex((segment) => segment.canCarry);
    if (target >= 0) automatic = { position: target, ttl: top.ttl };
  }
  const resolution = resolveBreakpoints(explicit, automatic);
  if (resolution.kind === 'rejected') return skip(resolution.reason);

  const running = createHash('sha256');
  writePiece(running, Buffer.from(HASH_VERSION));
  writePiece(running, Buffer.from(model));
  let cumulative = 0;
  let lookbackIndex = -1;
  let previousRun: unknown;
  const positions: CachePosition[] = segments.map((segment) => {
    const bytes = Buffer.from(pythonJson(segment.signature, true));
    writePiece(running, bytes);
    const tokens = memoizedTokens(segment, bytes);
    cumulative += tokens;
    const run = segment.kind === 'block' ? (segment.signature.v as Json).type : undefined;
    const joinsRun = (run === 'tool_use' || run === 'tool_result') && run === previousRun;
    if (!joinsRun) lookbackIndex++;
    previousRun = run;
    return {
      kind: segment.kind,
      messageIndex: segment.messageIndex,
      tokens,
      cumulativeTokens: cumulative,
      prefixHash: running.copy().digest('base64url'),
      lookbackIndex,
    };
  });

  const minimum = minCacheableTokens(model);
  // The last message with content: a trailing empty one (an effort-only `role: "system"`
  // message, `content: ''`) adds nothing to the prompt and must not shield this turn's input.
  const lastMessage = (body.messages as Json[]).findLastIndex(hasPromptContent);
  const firstOfLast =
    lastMessage < 0
      ? -1
      : positions.findIndex((p) => p.kind === 'block' && p.messageIndex === lastMessage);
  const merged = new Map<number, CacheTtl>();
  for (const breakpoint of resolution.breakpoints) {
    let position = breakpoint.position;
    if (position >= firstOfLast && firstOfLast >= 0) {
      // n-1. With a single message the position before it is the context: nothing to write.
      position = firstOfLast - 1;
      if (positions[position]?.kind !== 'block') continue;
    }
    if (merged.get(position) !== '1h') merged.set(position, breakpoint.ttl);
  }
  const breakpoints = [...merged]
    .filter(([position]) => (positions[position]?.cumulativeTokens ?? 0) >= minimum)
    .sort(([a], [b]) => a - b)
    .map(([position, ttl]) => ({ position, ttl }));

  return {
    kind: 'simulate',
    profile: {
      model,
      minCacheableTokens: minimum,
      positions,
      totalTokens: cumulative,
      breakpoints,
    },
  };
}

// ---------------------------------------------------------------------------
// Reading a profile against a ledger
// ---------------------------------------------------------------------------

/**
 * The longest cached prefix: from each breakpoint, walk back up to
 * {@link CACHE_LOOKBACK_POSITIONS} lookback steps (`lookbackIndex`; the breakpoint's own step is
 * 0) and stop at the first position `isCached` accepts. Read-only: the caller's ledger decides
 * what counts as cached (scope, expiry) and nothing is renewed here.
 */
export function findCacheHit(
  profile: CacheSimProfile,
  isCached: (prefixHash: string) => boolean,
): CacheHit | undefined {
  let best: CachePosition | undefined;
  let bestIndex = -1;
  for (const { position } of profile.breakpoints) {
    const start = profile.positions[position];
    if (start === undefined) continue;
    for (let index = position; index > bestIndex; index--) {
      const candidate = profile.positions[index];
      if (candidate === undefined) break;
      if (start.lookbackIndex - candidate.lookbackIndex > CACHE_LOOKBACK_POSITIONS) break;
      if (isCached(candidate.prefixHash)) {
        best = candidate;
        bestIndex = index;
        break;
      }
    }
  }
  if (best === undefined) return undefined;
  return { position: bestIndex, tokens: best.cumulativeTokens, prefixHash: best.prefixHash };
}

/**
 * Anthropic's split for a hit: the hit is read, everything after it up to the last breakpoint is
 * written, the rest is input. No breakpoints: all input.
 */
export function cacheSplit(profile: CacheSimProfile, hit: CacheHit | undefined): CacheSplit {
  const read = hit?.tokens ?? 0;
  const last = profile.breakpoints.at(-1);
  const upTo = last === undefined ? 0 : (profile.positions[last.position]?.cumulativeTokens ?? 0);
  const write = Math.max(0, upTo - read);
  return {
    inputTokens: profile.totalTokens - read - write,
    cacheReadTokens: read,
    cacheWriteTokens: write,
  };
}
