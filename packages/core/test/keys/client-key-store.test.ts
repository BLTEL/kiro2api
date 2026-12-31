/**
 * ClientKeyStore:客户端 Key 的 JSON 文件。只存 SHA-256 摘要;原子写入、权限 0600;读文件时
 * 保留不认识的字段;用量在内存累加,5 秒防抖落盘,`flush()` 立即写。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientKeyStore } from '../../src/keys/client-key-store.js';

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-keys-'));
  file = path.join(dir, 'client-keys.json');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function loaded(): ClientKeyStore {
  const store = new ClientKeyStore(file);
  store.load();
  return store;
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const CALL = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 80, cacheWriteTokens: 3 };

describe('ClientKeyStore', () => {
  it('has no keys and writes no file when the file does not exist', () => {
    const store = loaded();
    expect(store.list()).toEqual([]);
    expect(store.resolve('sk-anything')).toBeUndefined();
    store.flush();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('stores only the SHA-256 digest, owner-only, and the plaintext resolves to the key', () => {
    const store = loaded();
    const { key, plaintext } = store.create({ name: 'team-a', creditLimit: 100 });
    expect(plaintext).toMatch(/^sk-[A-Za-z0-9_-]{40,}$/);
    const text = fs.readFileSync(file, 'utf-8');
    expect(text).not.toContain(plaintext);
    expect(text).not.toContain(plaintext.slice(8));
    expect(text).toContain(sha256(plaintext));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(['client-keys.json']);

    expect(store.resolve(plaintext)?.id).toBe(key.id);
    expect(store.resolve(`${plaintext}x`)).toBeUndefined();
    expect(key).toMatchObject({ name: 'team-a', enabled: true, creditLimit: 100 });
    expect(plaintext.startsWith(key.prefix)).toBe(true);
    expect(key.prefix.length).toBeLessThan(10);
    // 重新加载后照样认得
    expect(loaded().resolve(plaintext)?.id).toBe(key.id);
  });

  it('compares every stored digest in constant time and does not stop at the first hit', () => {
    const store = loaded();
    const first = store.create({ name: 'a' });
    store.create({ name: 'b' });
    store.create({ name: 'c' });
    const spy = vi.spyOn(crypto, 'timingSafeEqual');
    expect(store.resolve(first.plaintext)?.id).toBe(first.key.id);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('keeps fields it does not know, at the top level, per key and inside usage', () => {
    const store = loaded();
    const { key } = store.create({ name: 'a' });
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    raw.futureTopLevel = { x: 1 };
    raw.keys[0].futureField = 'keep me';
    raw.keys[0].usage.futureCounter = 7;
    raw.keys[0].usage.ok.futureBucketField = 2;
    fs.writeFileSync(file, JSON.stringify(raw));

    const again = loaded();
    again.addUsage(key.id, { credits: 1.5, call: { ok: true, ...CALL } });
    again.flush();
    const after = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(after.futureTopLevel).toEqual({ x: 1 });
    expect(after.keys[0].futureField).toBe('keep me');
    expect(after.keys[0].usage.futureCounter).toBe(7);
    expect(after.keys[0].usage.ok.futureBucketField).toBe(2);
    expect(after.keys[0].usage.credits).toBe(1.5);
  });

  it('fills usage defaults for a key written without usage', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        keys: [
          {
            id: 'abcd1234',
            name: 'old',
            keySha256: sha256('sk-old'),
            prefix: 'sk-old',
            enabled: true,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
    );
    const store = loaded();
    expect(store.get('abcd1234')?.usage).toMatchObject({
      credits: 0,
      ok: { requests: 0, inputTokens: 0 },
      failed: { requests: 0 },
    });
    expect(store.resolve('sk-old')?.id).toBe('abcd1234');
  });

  it('rejects a file without a keys array instead of starting with no keys', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1 }));
    expect(() => loaded()).toThrow(/keys/);
  });

  describe('load rejects a malformed record rather than skipping it', () => {
    /** A valid record; each case below breaks one field of it. */
    const valid = (over: Record<string, unknown> = {}) => ({
      id: 'abcd1234',
      name: 'a',
      keySha256: sha256('sk-a'),
      prefix: 'sk-a',
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      usage: { credits: 0, ok: {}, failed: {} },
      ...over,
    });
    const write = (keys: unknown[], version: unknown = 1) =>
      fs.writeFileSync(file, JSON.stringify({ version, keys }));

    const CASES: [string, unknown[], RegExp][] = [
      ['id missing', [valid({ id: undefined })], /keys\[0\].*\bid\b/],
      ['id empty', [valid({ id: '  ' })], /keys\[0\].*\bid\b/],
      ['id not a string', [valid({ id: 12 })], /keys\[0\].*\bid\b/],
      [
        'id duplicated',
        [valid(), valid({ name: 'b', keySha256: sha256('sk-b') })],
        /keys\[1\].*id/,
      ],
      ['keySha256 not hex', [valid({ keySha256: 'nope' })], /keys\[0\].*keySha256/],
      ['keySha256 too short', [valid({ keySha256: 'ab'.repeat(16) })], /keys\[0\].*keySha256/],
      ['keySha256 missing', [valid({ keySha256: undefined })], /keys\[0\].*keySha256/],
      ['enabled a string', [valid({ enabled: 'false' })], /keys\[0\].*enabled/],
      ['enabled missing', [valid({ enabled: undefined })], /keys\[0\].*enabled/],
      ['creditLimit a string', [valid({ creditLimit: '100' })], /keys\[0\].*creditLimit/],
      ['creditLimit negative', [valid({ creditLimit: -1 })], /keys\[0\].*creditLimit/],
      ['creditLimit not finite', [valid({ creditLimit: null })], /keys\[0\].*creditLimit/],
      ['name not a string', [valid({ name: 7 })], /keys\[0\].*name/],
      ['credits a string', [valid({ usage: { credits: '9' } })], /keys\[0\].*credits/],
      [
        'a bucket count is not a number',
        [valid({ usage: { credits: 1, ok: { requests: '2' } } })],
        /keys\[0\].*requests/,
      ],
      ['a key is not an object', ['nope'], /keys\[0\]/],
    ];

    for (const [what, keys, message] of CASES) {
      it(what, () => {
        write(keys);
        expect(() => loaded()).toThrow(message);
      });
    }

    it('names the file and never the key material', () => {
      write([valid({ enabled: 'false' })]);
      let thrown: unknown;
      try {
        loaded();
      } catch (e) {
        thrown = e;
      }
      const text = String(thrown);
      expect(text).toContain(file);
      expect(text).not.toContain(sha256('sk-a'));
      expect(text).not.toContain('sk-a');
    });

    it('a record with every field right, and no limit, still loads', () => {
      write([
        valid({ creditLimit: undefined }),
        valid({ id: 'beef0001', keySha256: sha256('sk-b') }),
      ]);
      const store = loaded();
      expect(store.list().map((k) => k.id)).toEqual(['abcd1234', 'beef0001']);
      expect(store.resolve('sk-b')?.id).toBe('beef0001');
    });
  });

  it('refuses a file version it does not know and names the one it supports', () => {
    fs.writeFileSync(file, JSON.stringify({ version: 2, keys: [] }));
    expect(() => loaded()).toThrow(/version.*\b2\b|\b2\b.*version/);
    expect(() => loaded()).toThrow(/\b1\b/);
    // 没有 version 的文件按 1 读(此前的版本写过这种)
    fs.writeFileSync(file, JSON.stringify({ keys: [] }));
    expect(loaded().list()).toEqual([]);
  });

  it('adds credits and splits calls and tokens into ok / failed', () => {
    const store = loaded();
    const { key } = store.create({ name: 'a' });
    store.addUsage(key.id, { credits: 0.25 });
    store.addUsage(key.id, { call: { ok: true, ...CALL } });
    store.addUsage(key.id, { credits: 0.5, call: { ok: false, ...CALL } });
    store.addUsage(key.id, { call: { ok: false, ...CALL, inputTokens: 0 } });
    const u = store.get(key.id)?.usage;
    expect(u?.credits).toBe(0.75);
    expect(u?.ok).toEqual({ requests: 1, ...CALL });
    expect(u?.failed).toEqual({
      requests: 2,
      inputTokens: 10,
      outputTokens: 10,
      cacheReadTokens: 160,
      cacheWriteTokens: 6,
    });
    expect(u?.lastUsedAt).toBeDefined();
    // 不认识的 id、非法的 credits 不记
    store.addUsage('nope', { credits: 1 });
    store.addUsage(key.id, { credits: Number.NaN });
    store.addUsage(key.id, { credits: -1 });
    expect(store.get(key.id)?.usage.credits).toBe(0.75);
  });

  it('writes usage 5 s after the first change, and flush() writes at once', () => {
    vi.useFakeTimers();
    const store = loaded();
    const { key } = store.create({ name: 'a' });
    const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf-8')).keys[0].usage.credits;
    store.addUsage(key.id, { credits: 1 });
    vi.advanceTimersByTime(4_000);
    store.addUsage(key.id, { credits: 1 });
    expect(onDisk()).toBe(0);
    vi.advanceTimersByTime(1_000);
    expect(onDisk()).toBe(2);
    store.addUsage(key.id, { credits: 1 });
    store.flush();
    expect(onDisk()).toBe(3);
  });

  it('is over the limit once used credits reach it; no limit means never', () => {
    const store = loaded();
    const limited = store.create({ name: 'a', creditLimit: 1 }).key;
    const open = store.create({ name: 'b' }).key;
    expect(store.isOverLimit(limited.id)).toBe(false);
    store.addUsage(limited.id, { credits: 0.999 });
    expect(store.isOverLimit(limited.id)).toBe(false);
    store.addUsage(limited.id, { credits: 0.001 });
    expect(store.isOverLimit(limited.id)).toBe(true);
    store.addUsage(open.id, { credits: 1e9 });
    expect(store.isOverLimit(open.id)).toBe(false);
  });

  it('rotate: the old key stops resolving, the new one resolves, usage is kept', () => {
    const store = loaded();
    const { key, plaintext } = store.create({ name: 'a' });
    store.addUsage(key.id, { credits: 2 });
    const next = store.rotate(key.id);
    expect(next).toBeDefined();
    expect(next).not.toBe(plaintext);
    expect(store.resolve(plaintext)).toBeUndefined();
    expect(store.resolve(next as string)?.id).toBe(key.id);
    expect(store.get(key.id)?.usage.credits).toBe(2);
    expect(store.get(key.id)?.rotatedAt).toBeDefined();
    expect(fs.readFileSync(file, 'utf-8')).not.toContain(next as string);
    expect(store.rotate('nope')).toBeUndefined();
  });

  it('patch: rename, disable, change and clear the limit; rejects bad values', () => {
    const store = loaded();
    const { key } = store.create({ name: 'a', creditLimit: 5 });
    expect(store.patch(key.id, { name: 'b', enabled: false, creditLimit: 9 })).toMatchObject({
      name: 'b',
      enabled: false,
      creditLimit: 9,
    });
    expect(loaded().get(key.id)).toMatchObject({ name: 'b', enabled: false, creditLimit: 9 });
    expect(store.patch(key.id, { creditLimit: null })?.creditLimit).toBeUndefined();
    expect(() => store.patch(key.id, { creditLimit: -1 })).toThrow();
    expect(() => store.patch(key.id, { creditLimit: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => store.patch(key.id, { name: '' })).toThrow();
    expect(() => store.create({ name: 'x', creditLimit: Number.NaN })).toThrow();
    expect(store.patch('nope', { name: 'x' })).toBeUndefined();
  });

  it('reset: usage back to zero and written at once', () => {
    const store = loaded();
    const { key } = store.create({ name: 'a', creditLimit: 1 });
    store.addUsage(key.id, { credits: 3, call: { ok: true, ...CALL } });
    expect(store.isOverLimit(key.id)).toBe(true);
    expect(store.reset(key.id)).toBe(true);
    expect(store.isOverLimit(key.id)).toBe(false);
    const onDisk = loaded().get(key.id)?.usage;
    expect(onDisk).toMatchObject({ credits: 0, ok: { requests: 0 }, failed: { requests: 0 } });
    expect(onDisk?.resetAt).toBeDefined();
    expect(store.reset('nope')).toBe(false);
  });
});
