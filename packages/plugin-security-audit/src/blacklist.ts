import fs from 'node:fs';
import path from 'node:path';
import type { PluginLogger } from '@kiro2claude/plugin-api';
import Database from 'better-sqlite3';

/**
 * Hash blacklist for moderation hits.
 *
 * Only hashes the moderation API judged as hits are stored (never keyword /
 * credential hits). The request path reads the in-memory map only; new entries
 * are written to SQLite in batches every 5 seconds (and once on shutdown).
 * On startup the table is loaded back into memory.
 *
 * Storage keeps the first 12 hex characters of the SHA-256 text hash and the
 * category — never the text. An empty file path keeps the blacklist in memory
 * only.
 */

export const BLACKLIST_FLUSH_INTERVAL_MS = 5_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS blocked_hashes (
  hash_prefix TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  created_at INTEGER NOT NULL
)
`;

export interface HashBlacklistOptions {
  /** Empty = memory only. */
  readonly filePath: string;
  readonly logger?: PluginLogger;
  readonly flushIntervalMs?: number;
}

export class HashBlacklist {
  readonly #entries = new Map<string, string>();
  readonly #pending = new Map<string, string>();
  readonly #logger: PluginLogger | undefined;
  #db: Database.Database | undefined;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: HashBlacklistOptions) {
    this.#logger = options.logger;
    if (options.filePath === '') return;
    let db: Database.Database | undefined;
    try {
      const resolved = path.resolve(options.filePath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      db = new Database(resolved);
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.exec(SCHEMA);
      const rows = db.prepare('SELECT hash_prefix, category FROM blocked_hashes').all() as Array<{
        hash_prefix: string;
        category: string;
      }>;
      for (const row of rows) this.#entries.set(row.hash_prefix, row.category);
      this.#db = db;
      this.#timer = setInterval(
        () => this.flush(),
        options.flushIntervalMs ?? BLACKLIST_FLUSH_INTERVAL_MS,
      );
      this.#timer.unref();
    } catch {
      this.#logger?.warn(
        { reason: 'blacklist_db_open_failed' },
        'plugin-security-audit: hash blacklist database unavailable; keeping it in memory only',
      );
      try {
        db?.close();
      } catch {
        // The handle is unusable; nothing left to recover.
      }
      this.#db = undefined;
      this.#entries.clear();
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  has(prefix: string): boolean {
    return this.#entries.has(prefix);
  }

  category(prefix: string): string | undefined {
    return this.#entries.get(prefix);
  }

  add(prefix: string, category: string): void {
    if (this.#entries.has(prefix)) return;
    this.#entries.set(prefix, category);
    if (this.#db !== undefined) this.#pending.set(prefix, category);
  }

  /** Write every pending entry in one transaction. A failed write keeps them pending. */
  flush(): void {
    if (this.#db === undefined || this.#pending.size === 0) return;
    const rows = [...this.#pending.entries()];
    try {
      const db = this.#db;
      const insert = db.prepare(
        'INSERT OR IGNORE INTO blocked_hashes (hash_prefix, category, created_at) VALUES (?, ?, ?)',
      );
      const write = db.transaction((items: Array<[string, string]>) => {
        const createdAt = Date.now();
        for (const [prefix, category] of items) insert.run(prefix, category, createdAt);
      });
      write(rows);
      this.#pending.clear();
    } catch {
      this.#logger?.warn(
        { reason: 'blacklist_flush_failed' },
        'plugin-security-audit: failed to write the hash blacklist to disk',
      );
    }
  }

  /** Stop the timer, flush pending entries and close the database. */
  close(): void {
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    this.flush();
    try {
      this.#db?.close();
    } catch {
      // Closing an already-broken handle has no recovery path; ignore.
    }
    this.#db = undefined;
  }
}
