/**
 * JSON file that holds the gateway's client API keys (multi-key mode: account pool with an
 * admin key). The system key `KIRO2CLAUDE_API_KEY` is not in this file; it keeps working as
 * before. See `shared/auth-hook.ts` for how a request picks its key.
 *
 * - Only the SHA-256 digest of a key is stored. The plaintext is returned once, by `create` and
 *   `rotate`, and never kept or logged; `prefix` is a few leading characters for display.
 * - Written like `pool/account-store.ts`: temp file + rename, owner-only permissions. Fields
 *   this version does not know are kept on load and written back, at the top level, per key
 *   and inside `usage`.
 * - Usage is added in memory and written 5 s after the first change; `flush()` writes at once
 *   (shutdown). Key changes (create / rotate / patch / reset) are written at once.
 * - `usage.credits` are Kiro credits, the unit the pool accounts are billed in. They include
 *   failed and disconnected requests the upstream billed. Calls and tokens are split into
 *   `ok` and `failed`. Usage only grows until `reset()`; nothing resets it on a schedule.
 * - The limit is soft: `isOverLimit` compares what has been added so far, and a request's
 *   credits are added only when its usage-finish hook runs. Requests already in flight when
 *   the limit is reached still finish and are counted, so concurrent requests can overshoot it.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getLogger } from '../shared/logger.js';

/** Calls and tokens of one outcome. */
export interface ClientKeyBucket {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ClientKeyUsage {
  /** Kiro credits billed for this key's requests, failed and disconnected ones included. */
  credits: number;
  /** Requests that finished without an error and reached the client in full. */
  ok: ClientKeyBucket;
  /** Requests that ended in an error (also one sent in-band after a 200) or a disconnect. */
  failed: ClientKeyBucket;
  lastUsedAt?: string;
  /** When usage was last set back to zero (ISO); absent = never reset. */
  resetAt?: string;
}

export interface StoredClientKey {
  /** 8 hex characters; the request log's `client_key_id`. */
  id: string;
  name: string;
  /** SHA-256 of the key, lowercase hex. */
  keySha256: string;
  /** Leading characters of the key, for display only. */
  prefix: string;
  enabled: boolean;
  /** Credit cap; absent = no limit. */
  creditLimit?: number;
  createdAt: string;
  rotatedAt?: string;
  usage: ClientKeyUsage;
}

/** One request's contribution; see `addUsage`. */
export interface ClientKeyUsageDelta {
  credits?: number;
  /** Set once per finished request: which bucket the call and its tokens go to. */
  call?: { ok: boolean } & Omit<ClientKeyBucket, 'requests'>;
}

export interface ClientKeyPatch {
  name?: string;
  enabled?: boolean;
  /** `null` removes the limit. */
  creditLimit?: number | null;
}

interface StoreFile {
  version: typeof FILE_VERSION;
  keys: StoredClientKey[];
}

/** Only this version is read and written; see `load`. */
const FILE_VERSION = 1;

const SAVE_DEBOUNCE_MS = 5_000;
const PREFIX_LENGTH = 7;
const NAME_MAX_LENGTH = 100;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Compared against when a stored digest is malformed, so every key costs the same. */
const NO_MATCH = Buffer.alloc(32);

function emptyBucket(): ClientKeyBucket {
  return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

function emptyUsage(): ClientKeyUsage {
  return { credits: 0, ok: emptyBucket(), failed: emptyBucket() };
}

function digest(plaintext: string): Buffer {
  return crypto.createHash('sha256').update(plaintext, 'utf8').digest();
}

function newPlaintext(): string {
  return `sk-${crypto.randomBytes(32).toString('base64url')}`;
}

function checkName(name: unknown): string {
  if (typeof name !== 'string' || name.trim() === '' || name.length > NAME_MAX_LENGTH) {
    throw new Error(`name must be a non-empty string of at most ${NAME_MAX_LENGTH} characters`);
  }
  return name.trim();
}

function checkLimit(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) {
    throw new Error('creditLimit must be a finite number >= 0');
  }
  return limit;
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** A finite number >= 0 — what every stored count and limit has to be. */
function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * The record's usage, with the fields this version does not know kept and the ones it does
 * checked (`load`). Absent usage starts at zero: a hand-written key may leave it out.
 */
function checkUsage(raw: unknown, at: (what: string) => never): ClientKeyUsage {
  if (raw === undefined) return emptyUsage();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) at('has a non-object "usage"');
  const usage = raw as Record<string, unknown>;
  if (usage.credits !== undefined && !isCount(usage.credits)) {
    at('has a "usage.credits" that is not a finite number >= 0');
  }
  const bucket = (name: 'ok' | 'failed'): ClientKeyBucket => {
    const value = usage[name];
    if (value === undefined) return emptyBucket();
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      at(`has a non-object "usage.${name}"`);
    }
    const raw = value as Record<string, unknown>;
    for (const field of Object.keys(emptyBucket())) {
      if (raw[field] !== undefined && !isCount(raw[field])) {
        at(`has a "usage.${name}.${field}" that is not a finite number >= 0`);
      }
    }
    return { ...emptyBucket(), ...(raw as Partial<ClientKeyBucket>) };
  };
  return {
    ...emptyUsage(),
    ...(usage as Partial<ClientKeyUsage>),
    credits: usage.credits === undefined ? 0 : (usage.credits as number),
    ok: bucket('ok'),
    failed: bucket('failed'),
  };
}

export class ClientKeyStore {
  readonly filePath: string;
  #keys: StoredClientKey[] = [];
  /** Top-level fields of the file other than `version` / `keys`, written back unchanged. */
  #extra: Record<string, unknown> = {};
  #timer: NodeJS.Timeout | undefined;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  /**
   * Reads the file; a missing file means no keys. A file it cannot use throws, and the caller
   * (index.ts) refuses to start: until the admin API exists, hand-written JSON is the only way
   * to add a key, and a record silently skipped (or read with a field of the wrong type) looks
   * like a working key while the limit does not hold. The message says which record and which
   * field, never the key material.
   */
  load(): void {
    if (!fs.existsSync(this.filePath)) {
      this.#keys = [];
      this.#extra = {};
      return;
    }
    const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as Partial<StoreFile> &
      Record<string, unknown>;
    const bad = (what: string): never => {
      throw new Error(`client keys file ${this.filePath}: ${what}`);
    };
    // Absent = a file written before the field existed, which is version 1.
    if (raw.version !== undefined && raw.version !== FILE_VERSION) {
      bad(`unsupported version ${JSON.stringify(raw.version)}, this build reads ${FILE_VERSION}`);
    }
    if (!Array.isArray(raw.keys)) bad('has no "keys" array');
    const { version: _version, keys, ...extra } = raw as StoreFile & Record<string, unknown>;
    const ids = new Set<string>();
    const parsed = keys.map((k, i) => {
      const at = (what: string): never => bad(`keys[${i}] ${what}`);
      if (typeof k !== 'object' || k === null || Array.isArray(k)) at('is not an object');
      const key = k as unknown as Record<string, unknown>;
      const id = key.id;
      if (typeof id !== 'string' || id.trim() === '') at('has no "id"');
      if (ids.has(id as string)) at('has an "id" another key already uses');
      ids.add(id as string);
      if (typeof key.keySha256 !== 'string' || !SHA256_HEX.test(key.keySha256)) {
        at('has no "keySha256" of 64 lowercase hex characters');
      }
      if (typeof key.enabled !== 'boolean') at('has no boolean "enabled"');
      if (typeof key.name !== 'string') at('has no string "name"');
      if (key.creditLimit !== undefined && !isCount(key.creditLimit)) {
        at('has a "creditLimit" that is not a finite number >= 0');
      }
      return { ...(key as unknown as StoredClientKey), usage: checkUsage(key.usage, at) };
    });
    this.#extra = extra;
    this.#keys = parsed;
  }

  list(): readonly StoredClientKey[] {
    return this.#keys;
  }

  get(id: string): StoredClientKey | undefined {
    return this.#keys.find((k) => k.id === id);
  }

  /**
   * The key whose digest matches, enabled or not (the caller rejects disabled ones). Every
   * stored digest is compared with `timingSafeEqual`, also after a match.
   */
  resolve(plaintext: string): StoredClientKey | undefined {
    const presented = digest(plaintext);
    let hit: StoredClientKey | undefined;
    for (const k of this.#keys) {
      const stored =
        typeof k.keySha256 === 'string' && SHA256_HEX.test(k.keySha256)
          ? Buffer.from(k.keySha256, 'hex')
          : NO_MATCH;
      const equal = crypto.timingSafeEqual(presented, stored);
      if (equal && hit === undefined) hit = k;
    }
    return hit;
  }

  /** Adds a key; the plaintext is in the return value only. */
  create(input: { name: string; creditLimit?: number }): {
    key: StoredClientKey;
    plaintext: string;
  } {
    const name = checkName(input.name);
    const creditLimit = input.creditLimit === undefined ? undefined : checkLimit(input.creditLimit);
    const plaintext = newPlaintext();
    const key: StoredClientKey = {
      id: this.#newId(),
      name,
      keySha256: digest(plaintext).toString('hex'),
      prefix: plaintext.slice(0, PREFIX_LENGTH),
      enabled: true,
      ...(creditLimit === undefined ? {} : { creditLimit }),
      createdAt: new Date().toISOString(),
      usage: emptyUsage(),
    };
    this.#keys.push(key);
    this.saveNow();
    return { key, plaintext };
  }

  /** New plaintext for an existing key; the old one stops working, usage is kept. */
  rotate(id: string): string | undefined {
    const key = this.get(id);
    if (!key) return undefined;
    const plaintext = newPlaintext();
    key.keySha256 = digest(plaintext).toString('hex');
    key.prefix = plaintext.slice(0, PREFIX_LENGTH);
    key.rotatedAt = new Date().toISOString();
    this.saveNow();
    return plaintext;
  }

  patch(id: string, patch: ClientKeyPatch): StoredClientKey | undefined {
    const key = this.get(id);
    if (!key) return undefined;
    const name = patch.name === undefined ? undefined : checkName(patch.name);
    const limit =
      patch.creditLimit === undefined || patch.creditLimit === null
        ? patch.creditLimit
        : checkLimit(patch.creditLimit);
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
      throw new Error('enabled must be a boolean');
    }
    if (name !== undefined) key.name = name;
    if (patch.enabled !== undefined) key.enabled = patch.enabled;
    // undefined drops out of the JSON on the next write.
    if (limit !== undefined) key.creditLimit = limit ?? undefined;
    this.saveNow();
    return key;
  }

  /** Usage back to zero (the only way it goes down). Fields of `usage` this version does not know are dropped. */
  reset(id: string): boolean {
    const key = this.get(id);
    if (!key) return false;
    key.usage = { ...emptyUsage(), resetAt: new Date().toISOString() };
    this.saveNow();
    return true;
  }

  isOverLimit(id: string): boolean {
    const key = this.get(id);
    return key?.creditLimit !== undefined && key.usage.credits >= key.creditLimit;
  }

  /** In memory now, on disk within `SAVE_DEBOUNCE_MS`. Unknown ids and non-positive numbers are ignored. */
  addUsage(id: string, delta: ClientKeyUsageDelta): void {
    const key = this.get(id);
    if (!key) return;
    const credits = count(delta.credits);
    if (credits === 0 && !delta.call) return;
    key.usage.credits += credits;
    if (delta.call) {
      const b = delta.call.ok ? key.usage.ok : key.usage.failed;
      b.requests += 1;
      b.inputTokens += count(delta.call.inputTokens);
      b.outputTokens += count(delta.call.outputTokens);
      b.cacheReadTokens += count(delta.call.cacheReadTokens);
      b.cacheWriteTokens += count(delta.call.cacheWriteTokens);
      key.usage.lastUsedAt = new Date().toISOString();
    }
    this.#scheduleSave();
  }

  /** Writes pending usage now (shutdown); a no-op when nothing is pending. */
  flush(): void {
    if (this.#timer) this.saveNow();
  }

  saveNow(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const data = { ...this.#extra, version: FILE_VERSION, keys: this.#keys };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch (e) {
      getLogger().error({
        msg: 'client key store write failed',
        file: this.filePath,
        error: String(e),
      });
    }
  }

  #scheduleSave(): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.saveNow();
    }, SAVE_DEBOUNCE_MS);
    this.#timer.unref();
  }

  #newId(): string {
    for (;;) {
      const id = crypto.randomBytes(4).toString('hex');
      if (!this.get(id)) return id;
    }
  }
}
