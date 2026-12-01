/**
 * The egresses the admin added on the page, saved in `egress.json` next to the accounts
 * file (owner-only: the links hold the node credentials).
 *
 * Each record has a fixed `id` that accounts point to and a `name` the admin can change.
 * A `socks5://` link is used as is; a `vless://` link gets its own xray process (see
 * xray-process.ts). The live agents are published to kiro/egress.ts, which the request
 * paths read.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DIRECT_EGRESS,
  egressUsable,
  registerEgress,
  removeEgressOutlet,
  setEgressOutlet,
  setEgressReady,
  socksAgent,
} from '../kiro/egress.js';
import { getLogger } from '../shared/logger.js';
import { type EgressLink, parseEgressLink } from './egress-link.js';
import { XrayProcess } from './xray-process.js';

export interface EgressRecord {
  id: string;
  name: string;
  link: string;
  createdAt: string;
}

interface EgressFile {
  version: 1;
  egress: EgressRecord[];
}

/** What the admin page shows for one egress; never the link itself. */
export interface EgressInfo {
  id: string;
  name: string;
  kind: 'direct' | 'socks' | 'vless';
  summary: string;
  /** False while its xray process is starting or restarting. */
  ready: boolean;
  error?: string;
}

/** Shown as the name of `direct`. */
export const DIRECT_EGRESS_NAME = '直连';
const NAME_MAX = 32;

/** Starts xray processes; replaced in tests. */
export type XrayFactory = (
  opts: ConstructorParameters<typeof XrayProcess>[0],
) => Pick<XrayProcess, 'start' | 'stop' | 'lastError'>;

export interface EgressRegistryOptions {
  maxSockets: number;
  /** xray executable; default `xray` from PATH (the Docker image ships it). */
  xrayBin?: string;
  xray?: XrayFactory;
}

interface Live {
  record: EgressRecord;
  link: EgressLink;
  xray?: ReturnType<XrayFactory>;
}

export class EgressRegistry {
  readonly filePath: string;
  readonly #opts: EgressRegistryOptions;
  readonly #live = new Map<string, Live>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(filePath: string, opts: EgressRegistryOptions) {
    this.filePath = filePath;
    this.#opts = opts;
  }

  /** Load the file and bring every egress up. A node that fails keeps retrying in the background. */
  async start(): Promise<void> {
    let records: EgressRecord[] = [];
    if (fs.existsSync(this.filePath)) {
      const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<EgressFile>;
      records = Array.isArray(data.egress) ? data.egress : [];
    }
    // The synchronous part of each callback runs in file order, so the page and the even
    // split see the egresses in the order they were added.
    await Promise.all(
      records.map(async (record) => {
        let link: EgressLink;
        try {
          link = parseEgressLink(record.link);
        } catch (e) {
          getLogger().error({
            msg: 'egress link invalid, skipped',
            egress: record.id,
            error: (e as Error).message,
          });
          return;
        }
        const live: Live = { record, link };
        this.#live.set(record.id, live);
        registerEgress(record.id);
        try {
          await this.#activate(live, link, true);
        } catch (e) {
          getLogger().warn({
            msg: 'egress not up at startup, retrying',
            egress: record.id,
            error: (e as Error).message,
          });
        }
      }),
    );
  }

  stopAll(): void {
    for (const live of this.#live.values()) live.xray?.stop();
  }

  list(): EgressInfo[] {
    const rows: EgressInfo[] = [
      {
        id: DIRECT_EGRESS,
        name: DIRECT_EGRESS_NAME,
        kind: 'direct',
        summary: '本机网络',
        ready: true,
      },
    ];
    for (const { record, link, xray } of this.#live.values()) {
      rows.push({
        id: record.id,
        name: record.name,
        kind: link.kind,
        summary: link.summary,
        // now = 0: ignore a recent connection failure, report only whether it is running.
        ready: egressUsable(record.id, 0),
        error: xray?.lastError,
      });
    }
    return rows;
  }

  nameOf(id: string): string | undefined {
    if (id === DIRECT_EGRESS) return DIRECT_EGRESS_NAME;
    return this.#live.get(id)?.record.name;
  }

  /** Add an egress; a link that cannot start is refused and nothing is saved. */
  add(name: string, link: string): Promise<EgressInfo> {
    return this.#serial(async () => {
      const cleanName = this.#checkName(name);
      const parsed = parseEgressLink(link);
      const record: EgressRecord = {
        id: this.#newId(),
        name: cleanName,
        link: link.trim(),
        createdAt: new Date().toISOString(),
      };
      const live: Live = { record, link: parsed };
      await this.#activate(live, parsed, false);
      this.#live.set(record.id, live);
      this.#save();
      getLogger().info({ msg: 'egress added', egress: record.id, kind: parsed.kind });
      return this.#info(record.id);
    });
  }

  /** Rename and/or change the link. A new link must start before the old one is dropped. */
  update(id: string, patch: { name?: string; link?: string }): Promise<EgressInfo> {
    return this.#serial(async () => {
      const live = this.#live.get(id);
      if (!live) throw new NotFoundError();
      const name = patch.name === undefined ? undefined : this.#checkName(patch.name, id);
      if (patch.link !== undefined) {
        const parsed = parseEgressLink(patch.link);
        const old = live.xray;
        const next: Live = { record: live.record, link: parsed };
        await this.#activate(next, parsed, false);
        old?.stop();
        live.link = parsed;
        live.xray = next.xray;
        live.record.link = patch.link.trim();
        getLogger().info({ msg: 'egress link changed', egress: id, kind: parsed.kind });
      }
      if (name !== undefined) live.record.name = name;
      this.#save();
      return this.#info(id);
    });
  }

  /** Remove an egress. The caller moves its accounts elsewhere. */
  remove(id: string): Promise<void> {
    return this.#serial(async () => {
      const live = this.#live.get(id);
      if (!live) throw new NotFoundError();
      live.xray?.stop();
      this.#live.delete(id);
      removeEgressOutlet(id);
      this.#save();
      getLogger().info({ msg: 'egress removed', egress: id });
    });
  }

  async #activate(live: Live, link: EgressLink, retry: boolean): Promise<void> {
    const id = live.record.id;
    if (link.kind === 'socks') {
      setEgressOutlet(id, socksAgent(link.url, this.#opts.maxSockets));
      return;
    }
    const factory = this.#opts.xray ?? ((o) => new XrayProcess(o));
    const xray = factory({
      id,
      outbound: link.outbound,
      bin: this.#opts.xrayBin ?? 'xray',
      // A stopped (replaced or removed) process calls neither.
      onReady: (port) => {
        setEgressOutlet(id, socksAgent(`socks5h://127.0.0.1:${port}`, this.#opts.maxSockets));
      },
      onDown: () => setEgressReady(id, false),
    });
    live.xray = xray;
    try {
      await xray.start(retry);
    } catch (e) {
      if (!retry) xray.stop();
      throw e;
    }
  }

  #info(id: string): EgressInfo {
    const row = this.list().find((r) => r.id === id);
    if (!row) throw new NotFoundError();
    return row;
  }

  #checkName(raw: string, selfId?: string): string {
    const name = raw.trim();
    if (!name) throw new Error('名称不能为空');
    if (name.length > NAME_MAX) throw new Error(`名称最多 ${NAME_MAX} 个字`);
    if (/[\p{Cc}]/u.test(name)) throw new Error('名称里有控制字符');
    const lower = name.toLowerCase();
    if (lower === DIRECT_EGRESS || name === DIRECT_EGRESS_NAME) throw new Error('这个名称是保留的');
    for (const { record } of this.#live.values()) {
      if (record.id !== selfId && record.name.toLowerCase() === lower) {
        throw new Error(`已经有叫「${name}」的出口`);
      }
    }
    return name;
  }

  #newId(): string {
    for (;;) {
      const id = `e${crypto.randomBytes(4).toString('hex')}`;
      if (!this.#live.has(id)) return id;
    }
  }

  #save(): void {
    const data: EgressFile = {
      version: 1,
      egress: [...this.#live.values()].map((l) => l.record),
    };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}

export class NotFoundError extends Error {
  constructor() {
    super('egress not found');
    this.name = 'NotFoundError';
  }
}
