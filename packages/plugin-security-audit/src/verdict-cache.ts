/**
 * In-memory conclusion cache for moderation verdicts (`hash → hit/clean`).
 *
 * Map insertion order is the eviction order (FIFO): expired entries are
 * removed on read, and exceeding `maxEntries` drops the oldest entries. The
 * cache is keyed by the full SHA-256 audit hash; nothing user-readable is
 * stored. `updateConfigSignature` clears it when the thresholds, API base URL
 * or API model change, so a verdict obtained under different settings is
 * never reused.
 */

export interface CachedVerdict {
  readonly hit: boolean;
  readonly category?: string;
}

interface CacheEntry extends CachedVerdict {
  readonly expiresAt: number;
}

export interface VerdictCacheOptions {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly configSignature?: string;
  readonly now?: () => number;
}

export class VerdictCache {
  readonly #entries = new Map<string, CacheEntry>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  #configSignature: string;

  constructor(options: VerdictCacheOptions) {
    this.#ttlMs = options.ttlMs;
    this.#maxEntries = Math.max(0, Math.floor(options.maxEntries));
    this.#now = options.now ?? Date.now;
    this.#configSignature = options.configSignature ?? '';
  }

  get size(): number {
    return this.#entries.size;
  }

  get(hash: string): CachedVerdict | undefined {
    const entry = this.#entries.get(hash);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(hash);
      return undefined;
    }
    return {
      hit: entry.hit,
      ...(entry.category === undefined ? {} : { category: entry.category }),
    };
  }

  set(hash: string, verdict: CachedVerdict): void {
    if (this.#ttlMs <= 0 || this.#maxEntries === 0) return;
    this.#entries.set(hash, {
      hit: verdict.hit,
      ...(verdict.category === undefined ? {} : { category: verdict.category }),
      expiresAt: this.#now() + this.#ttlMs,
    });
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  /** Changing thresholds / API base URL / model invalidates every cached verdict. */
  updateConfigSignature(signature: string): void {
    if (signature === this.#configSignature) return;
    this.#configSignature = signature;
    this.#entries.clear();
  }

  clear(): void {
    this.#entries.clear();
  }
}
