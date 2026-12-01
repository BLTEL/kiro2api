/**
 * Per-account egress: which network exit an account's upstream traffic leaves from.
 *
 * `direct` is the host's own connection. Every other egress is a SOCKS5 proxy named in
 * `KIRO2CLAUDE_EGRESS` (e.g. an xray sidecar that turns a VLESS node into a local SOCKS
 * port). An account always uses its own egress for everything it sends upstream — chat,
 * token refresh, quota and model queries — so the upstream sees one account on one IP.
 *
 * There is deliberately no fallback to `direct`: an egress that cannot connect takes its
 * accounts out of rotation for a short while (`markEgressDown`) and the pool serves the
 * request from another account. Falling back would put the account on a second IP, which
 * is exactly what the split is meant to avoid.
 */

import type https from 'node:https';
import { SocksProxyAgent } from 'socks-proxy-agent';

export const DIRECT_EGRESS = 'direct';

/** How long a failed egress stays out of rotation before requests try it again. */
export const EGRESS_DOWN_MS = 30_000;

export interface EgressSpec {
  name: string;
  /** `socks5h://host:port` (or `socks5://`, `socks://`); credentials allowed in the URL. */
  url: string;
}

/** The egress named by an account was removed from the configuration. */
export class EgressUnavailableError extends Error {
  constructor(name: string) {
    super(`egress "${name}" is not configured`);
    this.name = 'EgressUnavailableError';
  }
}

/** Axios options that send one request through an egress (empty = the default agent). */
export interface EgressHttp {
  httpsAgent?: https.Agent;
  proxy?: false;
}

interface Outlet {
  name: string;
  url: string;
  agent: https.Agent;
}

const outlets = new Map<string, Outlet>();
const downUntil = new Map<string, number>();

/** Startup: build one keep-alive SOCKS agent per configured egress. */
export function initEgress(specs: readonly EgressSpec[], maxSockets: number): void {
  outlets.clear();
  downUntil.clear();
  for (const s of specs) {
    const agent = new SocksProxyAgent(s.url, {
      keepAlive: true,
      maxSockets,
      maxFreeSockets: maxSockets,
    }) as unknown as https.Agent;
    outlets.set(s.name, { name: s.name, url: s.url, agent });
  }
}

/** `direct` first, then the configured egresses in configuration order. */
export function egressNames(): string[] {
  return [DIRECT_EGRESS, ...outlets.keys()];
}

export function isKnownEgress(name: string): boolean {
  return name === DIRECT_EGRESS || outlets.has(name);
}

/** An account's egress; absent means `direct`. */
export function egressOf(name: string | undefined): string {
  return name ?? DIRECT_EGRESS;
}

/** Configured and not inside a down window. `direct` is never marked down. */
export function egressUsable(name: string | undefined, now = Date.now()): boolean {
  const n = egressOf(name);
  if (n === DIRECT_EGRESS) return true;
  if (!outlets.has(n)) return false;
  return (downUntil.get(n) ?? 0) <= now;
}

/** Epoch ms until which the egress is out of rotation (0 = up). */
export function egressDownUntil(name: string, now = Date.now()): number {
  const until = downUntil.get(name) ?? 0;
  return until > now ? until : 0;
}

export function markEgressDown(name: string, now = Date.now()): void {
  if (name === DIRECT_EGRESS || !outlets.has(name)) return;
  downUntil.set(name, Math.max(downUntil.get(name) ?? 0, now + EGRESS_DOWN_MS));
}

export function markEgressUp(name: string): void {
  downUntil.delete(name);
}

/** Axios options for a request from an account on `name`. Throws for a removed egress. */
export function egressHttp(name: string | undefined): EgressHttp {
  const n = egressOf(name);
  if (n === DIRECT_EGRESS) return {};
  const outlet = outlets.get(n);
  if (!outlet) throw new EgressUnavailableError(n);
  // `proxy: false`: never let an HTTP(S)_PROXY env var put a second proxy in front.
  return { httpsAgent: outlet.agent, proxy: false };
}

/** Proxy URL without the password, for display. */
export function egressDisplayUrl(name: string): string | undefined {
  const outlet = outlets.get(name);
  if (!outlet) return undefined;
  try {
    const u = new URL(outlet.url);
    if (u.password) u.password = '***';
    return u.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

/**
 * Parse `KIRO2CLAUDE_EGRESS`: comma-separated `name=socks5h://host:port`. Names are
 * lower-case letters, digits, `-` and `_`; `direct` is reserved.
 */
export function parseEgressSpecs(raw: string | undefined): EgressSpec[] {
  if (!raw?.trim()) return [];
  const specs: EgressSpec[] = [];
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const eq = item.indexOf('=');
    if (eq <= 0) throw new Error(`KIRO2CLAUDE_EGRESS entry must be name=url, got: ${item}`);
    const name = item.slice(0, eq).trim();
    const url = item.slice(eq + 1).trim();
    if (!/^[a-z0-9_-]{1,32}$/.test(name)) {
      throw new Error(`KIRO2CLAUDE_EGRESS name must match [a-z0-9_-]{1,32}, got: ${name}`);
    }
    if (name === DIRECT_EGRESS) throw new Error('KIRO2CLAUDE_EGRESS name "direct" is reserved');
    if (specs.some((s) => s.name === name)) {
      throw new Error(`KIRO2CLAUDE_EGRESS name is duplicated: ${name}`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`KIRO2CLAUDE_EGRESS url is invalid for ${name}`);
    }
    if (!['socks5h:', 'socks5:', 'socks:'].includes(parsed.protocol) || !parsed.port) {
      throw new Error(
        `KIRO2CLAUDE_EGRESS url for ${name} must be socks5h://host:port (or socks5://, socks://)`,
      );
    }
    specs.push({ name, url });
  }
  return specs;
}
