import { describe, expect, it } from 'vitest';
import { VerdictCache } from '../src/verdict-cache.js';

describe('VerdictCache', () => {
  it('returns a verdict until its TTL expires', () => {
    let now = 1_000;
    const cache = new VerdictCache({ ttlMs: 1_000, maxEntries: 10, now: () => now });
    cache.set('a'.repeat(64), { hit: true, category: 'hate' });
    expect(cache.get('a'.repeat(64))).toEqual({ hit: true, category: 'hate' });
    now = 1_999;
    expect(cache.get('a'.repeat(64))).toEqual({ hit: true, category: 'hate' });
    now = 2_000;
    expect(cache.get('a'.repeat(64))).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('caches clean verdicts too', () => {
    const cache = new VerdictCache({ ttlMs: 1_000, maxEntries: 10 });
    cache.set('b'.repeat(64), { hit: false });
    expect(cache.get('b'.repeat(64))).toEqual({ hit: false });
  });

  it('evicts the oldest inserted entry when maxEntries is exceeded', () => {
    const cache = new VerdictCache({ ttlMs: 60_000, maxEntries: 2 });
    cache.set('a'.repeat(64), { hit: true, category: 'one' });
    cache.set('b'.repeat(64), { hit: false });
    cache.set('c'.repeat(64), { hit: true, category: 'three' });
    expect(cache.size).toBe(2);
    expect(cache.get('a'.repeat(64))).toBeUndefined();
    expect(cache.get('b'.repeat(64))).toEqual({ hit: false });
    expect(cache.get('c'.repeat(64))).toEqual({ hit: true, category: 'three' });
  });

  it('clears everything when the config signature changes', () => {
    const cache = new VerdictCache({
      ttlMs: 60_000,
      maxEntries: 10,
      configSignature: 'base|model|thresholds',
    });
    cache.set('c'.repeat(64), { hit: true, category: 'hate' });
    cache.updateConfigSignature('base|model|thresholds');
    expect(cache.size).toBe(1);
    cache.updateConfigSignature('other-base|model|thresholds');
    expect(cache.size).toBe(0);
    expect(cache.get('c'.repeat(64))).toBeUndefined();
  });

  it('stores nothing when the TTL or maxEntries is 0', () => {
    const noTtl = new VerdictCache({ ttlMs: 0, maxEntries: 10 });
    noTtl.set('d'.repeat(64), { hit: true });
    expect(noTtl.get('d'.repeat(64))).toBeUndefined();
    const noEntries = new VerdictCache({ ttlMs: 60_000, maxEntries: 0 });
    noEntries.set('d'.repeat(64), { hit: true });
    expect(noEntries.get('d'.repeat(64))).toBeUndefined();
  });
});
