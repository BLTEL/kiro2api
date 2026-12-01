/**
 * One xray child process per VLESS egress: it opens a SOCKS5 port on 127.0.0.1 and sends
 * everything out through the node. Keeping one process per egress means adding, changing
 * or removing an egress never interrupts the requests running on the others.
 *
 * The config goes in on stdin (`-config stdin:`), so the node's secrets are never written
 * to a temp file. When the process dies it is restarted with a backoff; each start picks a
 * fresh free port and reports it through `onReady`.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import net from 'node:net';
import { getLogger } from '../shared/logger.js';
import { xrayConfig } from './egress-link.js';

/** How long one start may take before it counts as failed. */
const START_TIMEOUT_MS = 8_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** A run that lasted this long resets the restart backoff. */
const HEALTHY_RUN_MS = 60_000;
/** At most one xray warning line per process at warn level in this window; the rest go to debug. */
const WARN_EVERY_MS = 10_000;
const TAIL_LINES = 12;

export interface XrayOptions {
  /** Egress id, for logs. */
  id: string;
  outbound: Record<string, unknown>;
  bin: string;
  /** Called after every successful (re)start with the local SOCKS port; never after stop(). */
  onReady: (port: number) => void;
  /** Called when a running process exits unexpectedly; never after stop(). */
  onDown: () => void;
}

const running = new Set<ChildProcess>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const child of running) child.kill('SIGTERM');
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class XrayProcess {
  readonly #opts: XrayOptions;
  #child: ChildProcess | undefined;
  #stopped = false;
  #retry = false;
  #backoff = BACKOFF_MIN_MS;
  #retryTimer: NodeJS.Timeout | undefined;
  #tail: string[] = [];
  #lastWarn = 0;
  #lastError: string | undefined;

  constructor(opts: XrayOptions) {
    this.#opts = opts;
    installExitHook();
  }

  /** Last start failure or exit reason, shown on the admin page. Cleared on a good start. */
  get lastError(): string | undefined {
    return this.#lastError;
  }

  /**
   * Start and wait until the SOCKS port accepts connections. With `retry`, a failed start
   * (and any later crash) is retried in the background; without it, a failed start rejects
   * and the process stays stopped — used when the admin adds a link, so a bad one is refused.
   */
  async start(retry: boolean): Promise<void> {
    this.#retry = retry;
    try {
      await this.#launch();
    } catch (e) {
      if (retry) this.#scheduleRetry();
      throw e;
    }
    // Later crashes are always restarted: the link was good once.
    this.#retry = true;
  }

  stop(): void {
    this.#stopped = true;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#child?.kill('SIGTERM');
    this.#child = undefined;
  }

  async #launch(): Promise<void> {
    const port = await freePort();
    this.#tail = [];
    const child = spawn(this.#opts.bin, ['run', '-config', 'stdin:'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#child = child;
    running.add(child);
    const startedAt = Date.now();
    let exited = false;
    let spawnError: Error | undefined;
    child.once('error', (e) => {
      spawnError = e;
      exited = true;
      running.delete(child);
    });
    for (const stream of [child.stdout, child.stderr]) {
      let buf = '';
      stream?.setEncoding('utf8');
      stream?.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl >= 0) {
          this.#line(buf.slice(0, nl).trim());
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
        }
      });
    }
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(xrayConfig(this.#opts.outbound, port));

    let ready = false;
    child.once('exit', (code, signal) => {
      exited = true;
      running.delete(child);
      if (this.#child === child) this.#child = undefined;
      if (!ready || this.#stopped) return;
      this.#lastError = `xray 退出（${signal ?? `code ${code}`}）${this.#tailText()}`;
      getLogger().warn({
        msg: 'egress xray exited',
        egress: this.#opts.id,
        code,
        signal,
        tail: this.#tail.slice(-3).join(' | '),
      });
      this.#opts.onDown();
      if (Date.now() - startedAt >= HEALTHY_RUN_MS) this.#backoff = BACKOFF_MIN_MS;
      if (this.#retry) this.#scheduleRetry();
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!exited && !this.#stopped && Date.now() < deadline) {
      if (await canConnect(port)) {
        ready = true;
        break;
      }
      await sleep(100);
    }
    if (!ready || this.#stopped) {
      child.kill('SIGTERM');
      const reason = spawnError
        ? spawnError.message.includes('ENOENT')
          ? `找不到 xray 程序（${this.#opts.bin}）`
          : spawnError.message
        : this.#stopped
          ? 'xray 已停止'
          : exited
            ? `xray 启动失败${this.#tailText()}`
            : `xray ${START_TIMEOUT_MS / 1000} 秒内没有就绪${this.#tailText()}`;
      this.#lastError = reason;
      throw new Error(reason);
    }
    this.#lastError = undefined;
    getLogger().info({ msg: 'egress xray started', egress: this.#opts.id, port });
    this.#opts.onReady(port);
  }

  #scheduleRetry(): void {
    if (this.#stopped || this.#retryTimer) return;
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, BACKOFF_MAX_MS);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#stopped) return;
      this.#launch().catch((e: unknown) => {
        getLogger().warn({
          msg: 'egress xray restart failed',
          egress: this.#opts.id,
          error: e instanceof Error ? e.message : String(e),
        });
        this.#scheduleRetry();
      });
    }, delay);
    this.#retryTimer.unref();
  }

  #line(line: string): void {
    if (!line) return;
    this.#tail.push(line);
    if (this.#tail.length > TAIL_LINES) this.#tail.shift();
    const now = Date.now();
    const loud = /\[(Warning|Error)\]/.test(line) && !/ started$/.test(line);
    if (loud && now - this.#lastWarn >= WARN_EVERY_MS) {
      this.#lastWarn = now;
      getLogger().warn({ msg: 'egress xray', egress: this.#opts.id, line });
    } else {
      getLogger().debug({ msg: 'egress xray', egress: this.#opts.id, line });
    }
  }

  #tailText(): string {
    // The most telling lines are the last ones (xray prints the config error before exiting).
    const lines = this.#tail.filter((l) => !/^Xray \d|^A unified platform/.test(l));
    return lines.length ? `：${lines.slice(-2).join(' | ').slice(0, 300)}` : '';
  }
}
