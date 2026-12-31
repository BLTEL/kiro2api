/**
 * JSON file that holds pool accounts: credentials, display metadata and
 * cumulative stats. Written atomically (temp file + rename) with owner-only
 * permissions, because it holds refresh tokens and client secrets in plain
 * text, exactly as kiro-cli's own SQLite database does.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { KiroCredentials } from '../kiro/model/credentials.js';
import { getLogger } from '../shared/logger.js';

/**
 * How the account entered the pool. `kiro-cli` keeps its credential in kiro-cli's SQLite;
 * `api-key` holds a Kiro API key, which is its own bearer and is never refreshed; `social`
 * is a GitHub / Google sign-in, refreshed by Kiro's own auth service.
 */
export type AccountSource = 'builder-id' | 'idc' | 'import' | 'kiro-cli' | 'api-key' | 'social';

export interface AccountStats {
  requests: number;
  failures: number;
  credits: number;
  lastUsedAt?: string;
  lastError?: string;
  lastErrorAt?: string;
}

/** Credits granted on top of the monthly plan (bonuses, free trial), summed over the active ones. */
export interface ExtraQuota {
  current: number;
  limit: number;
  /** Earliest expiry among the active grants. */
  expiresAt?: string;
}

export interface AccountQuota {
  /** Monthly plan usage and limit only; `extra` is kept apart. */
  current: number;
  limit: number;
  extra?: ExtraQuota;
  /** Credits the upstream billing events reported since `checkedAt`; reset on every query. */
  sinceCheck?: number;
  checkedAt: string;
  /** When the upstream resets the monthly plan (`nextDateReset`), if it said. */
  resetsAt?: string;
}

/** Where counting of the current period started (see `CreditAudit`). */
export interface AuditPeriod {
  /** Upstream usage at the start: what the account had used before counting began. */
  baseline: number;
  /**
   * `stats.credits` at the start; our count this period = `stats.credits` − this. Kept as a
   * snapshot rather than a running sum, so credits billed by a gateway version without the
   * audit (a rollback) still count as ours after upgrading again.
   */
  creditsAtStart: number;
  /** `quota.resetsAt` of the period; absent when the upstream gave none. */
  resetsAt?: string;
  /** When counting started (ISO); the request log's lost-metering rows are counted from here. */
  startedAt: string;
}

/**
 * Our own credit count next to the upstream one, to spot an account that is also used
 * somewhere else (`auditCredits` in account-pool.ts). A period is one upstream quota cycle,
 * told apart by its reset time (`quota.resetsAt`, the upstream `nextDateReset`).
 */
export interface CreditAudit {
  /**
   * Started at the account's first successful quota query (when it joined the pool, or the
   * first one after upgrading), restarted when a new period begins. Absent = not started.
   */
  period?: AuditPeriod;
  /** The last quota query: upstream usage, our count then, and gap = upstream − ours − baseline. */
  lastCheck?: { upstream: number; ours: number; gap: number; at: string };
  /** Quota queries in a row whose gap reached the threshold, counted at least 10 min apart. */
  strikes: number;
  /** When the last strike was counted (ISO); absent while `strikes` is 0. */
  lastStrikeAt?: string;
  /** Set after 3 strikes in a row, cleared when the gap falls back. Shown only, never disables. */
  usedElsewhere: boolean;
}

export interface StoredAccount {
  id: string;
  name: string;
  enabled: boolean;
  createdAt: string;
  source: AccountSource;
  startUrl?: string;
  /** Empty for `kiro-cli` accounts: their credential lives in SQLite. */
  credentials: KiroCredentials;
  email?: string;
  subscription?: string;
  quota?: AccountQuota;
  /** Upstream ids of the models the plan offers (ListAvailableModels); absent = not queried yet. */
  models?: string[];
  modelsCheckedAt?: string;
  /** Why the pool disabled the account on its own (cleared when re-enabled). */
  disabledReason?: string;
  /**
   * Set only when the pool disabled the account because its quota ran out: the pool turns
   * it back on at this time (the upstream reset). Accounts disabled by hand never have it.
   */
  autoEnableAt?: string;
  /**
   * Network exit for everything this account sends upstream (`kiro/egress.ts`): `direct` or an
   * egress id from egress.json (pool/egress-registry.ts). Absent = never assigned = `direct`.
   */
  egress?: string;
  stats: AccountStats;
  /** Absent in accounts.json written before the audit existed; `load()` fills the defaults. */
  audit?: CreditAudit;
}

interface StoreFile {
  version: 1;
  accounts: StoredAccount[];
}

const SAVE_DEBOUNCE_MS = 2_000;

export function newAccountId(): string {
  return crypto.randomBytes(4).toString('hex');
}

export function emptyStats(): AccountStats {
  return { requests: 0, failures: 0, credits: 0 };
}

export function emptyAudit(): CreditAudit {
  return { strikes: 0, usedElsewhere: false };
}

export class AccountStore {
  readonly filePath: string;
  #accounts: StoredAccount[] = [];
  #timer: NodeJS.Timeout | undefined;

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  load(): void {
    if (!fs.existsSync(this.filePath)) {
      this.#accounts = [];
      return;
    }
    const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as Partial<StoreFile>;
    if (!Array.isArray(raw.accounts)) {
      throw new Error(`accounts file ${this.filePath} has no "accounts" array`);
    }
    this.#accounts = raw.accounts.map((a) => ({
      ...a,
      stats: { ...emptyStats(), ...a.stats },
      audit: { ...emptyAudit(), ...a.audit },
    }));
  }

  list(): readonly StoredAccount[] {
    return this.#accounts;
  }

  get(id: string): StoredAccount | undefined {
    return this.#accounts.find((a) => a.id === id);
  }

  add(account: StoredAccount): void {
    this.#accounts.push(account);
    this.saveNow();
  }

  remove(id: string): boolean {
    const before = this.#accounts.length;
    this.#accounts = this.#accounts.filter((a) => a.id !== id);
    if (this.#accounts.length === before) return false;
    this.saveNow();
    return true;
  }

  /** Coalesce frequent stat updates into one write. */
  scheduleSave(): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.saveNow();
    }, SAVE_DEBOUNCE_MS);
    this.#timer.unref();
  }

  saveNow(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const data: StoreFile = { version: 1, accounts: this.#accounts };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch (e) {
      getLogger().error({
        msg: 'account store write failed',
        file: this.filePath,
        error: String(e),
      });
    }
  }
}
