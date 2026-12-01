/**
 * Per-account egress: which network exit an account's upstream traffic leaves from.
 *
 * `direct` is the host's own connection. Every other egress is a SOCKS5 endpoint, either a
 * proxy the admin pasted as `socks5://…` or a local port an xray child process opens for a
 * pasted `vless://…` link (see pool/egress-registry.ts). An account always uses its own
 * egress for everything it sends upstream — chat, token refresh, quota and model queries —
 * so the upstream sees one account on one IP.
 *
 * Accounts store the egress id; the display name lives in the registry and can change.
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

/** The egress named by an account is not configured (removed, or never existed). */
export class EgressUnavailableError extends Error {
  constructor(id: string) {
    super(`egress "${id}" is not configured or not started`);
    this.name = 'EgressUnavailableError';
  }
}

/** Axios options that send one request through an egress (empty = the default agent). */
export interface EgressHttp {
  httpsAgent?: https.Agent;
  proxy?: false;
}

interface Outlet {
  /** Absent until the local xray process behind it first comes up. */
  agent?: https.Agent;
  /** False while the local xray process behind it is (re)starting. */
  ready: boolean;
}

const outlets = new Map<string, Outlet>();
const downUntil = new Map<string, number>();

/** Keep-alive SOCKS agent for one egress. */
export function socksAgent(url: string, maxSockets: number): https.Agent {
  return new SocksProxyAgent(url, {
    keepAlive: true,
    maxSockets,
    maxFreeSockets: maxSockets,
  }) as unknown as https.Agent;
}

/** Register an egress that is not ready yet (its xray process is starting). Keeps the order. */
export function registerEgress(id: string): void {
  if (!outlets.has(id)) outlets.set(id, { ready: false });
}

/** Register or replace the agent of an egress and mark it ready, in configuration order. */
export function setEgressOutlet(id: string, agent: https.Agent): void {
  const old = outlets.get(id);
  if (old?.agent && old.agent !== agent) old.agent.destroy();
  outlets.set(id, { agent, ready: true });
}

export function setEgressReady(id: string, ready: boolean): void {
  const outlet = outlets.get(id);
  if (outlet) outlet.ready = ready;
}

export function removeEgressOutlet(id: string): void {
  outlets.get(id)?.agent?.destroy();
  outlets.delete(id);
  downUntil.delete(id);
}

/** Tests: forget every egress. */
export function resetEgress(): void {
  for (const id of [...outlets.keys()]) removeEgressOutlet(id);
  downUntil.clear();
}

/** `direct` first, then the configured egresses in configuration order. */
export function egressIds(): string[] {
  return [DIRECT_EGRESS, ...outlets.keys()];
}

export function isKnownEgress(id: string): boolean {
  return id === DIRECT_EGRESS || outlets.has(id);
}

/** An account's egress; absent means `direct`. */
export function egressOf(id: string | undefined): string {
  return id ?? DIRECT_EGRESS;
}

/** Configured, ready and not inside a down window. `direct` is always usable. */
export function egressUsable(id: string | undefined, now = Date.now()): boolean {
  const n = egressOf(id);
  if (n === DIRECT_EGRESS) return true;
  const outlet = outlets.get(n);
  if (!outlet?.ready) return false;
  return (downUntil.get(n) ?? 0) <= now;
}

/** Epoch ms until which the egress is out of rotation (0 = up). */
export function egressDownUntil(id: string, now = Date.now()): number {
  const until = downUntil.get(id) ?? 0;
  return until > now ? until : 0;
}

export function markEgressDown(id: string, now = Date.now()): void {
  if (id === DIRECT_EGRESS || !outlets.has(id)) return;
  downUntil.set(id, Math.max(downUntil.get(id) ?? 0, now + EGRESS_DOWN_MS));
}

export function markEgressUp(id: string): void {
  downUntil.delete(id);
}

/** Axios options for a request from an account on `id`. Throws for an unknown egress. */
export function egressHttp(id: string | undefined): EgressHttp {
  const n = egressOf(id);
  if (n === DIRECT_EGRESS) return {};
  const agent = outlets.get(n)?.agent;
  if (!agent) throw new EgressUnavailableError(n);
  // `proxy: false`: never let an HTTP(S)_PROXY env var put a second proxy in front.
  return { httpsAgent: agent, proxy: false };
}
