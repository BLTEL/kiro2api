/**
 * Proxy links the admin pastes to add an egress.
 *
 * - `vless://uuid@host:port?…#remark` (TCP, with Reality / TLS / no security): run through a
 *   local xray process, see xray-process.ts.
 * - `socks5h://`, `socks5://`, `socks://` (optionally `user:pass@`): used directly.
 *
 * `summary` is what the page shows; it never contains the UUID or a password.
 */

export type EgressLink =
  | { kind: 'socks'; url: string; summary: string }
  | { kind: 'vless'; outbound: Record<string, unknown>; summary: string };

const SOCKS_PROTOCOLS = ['socks5h:', 'socks5:', 'socks:'];

function hostOf(u: URL): string {
  return u.hostname.replace(/^\[(.*)\]$/, '$1');
}

function portOf(u: URL, what: string): number {
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${what} 链接缺少端口`);
  }
  return port;
}

export function parseEgressLink(raw: string): EgressLink {
  const link = raw.trim();
  let u: URL;
  try {
    u = new URL(link);
  } catch {
    throw new Error('链接格式不对，支持 vless:// 和 socks5://');
  }
  if (SOCKS_PROTOCOLS.includes(u.protocol)) {
    const host = hostOf(u);
    if (!host) throw new Error('SOCKS 链接缺少地址');
    const port = portOf(u, 'SOCKS');
    return { kind: 'socks', url: link, summary: `socks · ${host}:${port}` };
  }
  if (u.protocol === 'vless:') return parseVless(u);
  throw new Error(`不支持 ${u.protocol}// 链接，支持 vless:// 和 socks5://`);
}

function parseVless(u: URL): EgressLink {
  const id = decodeURIComponent(u.username);
  const host = hostOf(u);
  if (!id) throw new Error('VLESS 链接缺少 UUID');
  if (!host) throw new Error('VLESS 链接缺少地址');
  const port = portOf(u, 'VLESS');
  const q = u.searchParams;
  const get = (k: string): string | undefined => {
    const v = q.get(k)?.trim();
    return v ? v : undefined;
  };

  const network = get('type') ?? 'tcp';
  if (network !== 'tcp' && network !== 'raw') {
    throw new Error(`暂只支持 TCP 传输的 VLESS 节点，这个是 ${network}`);
  }
  const headerType = get('headerType') ?? 'none';
  if (headerType !== 'none') throw new Error(`暂不支持 headerType=${headerType}`);

  const user: Record<string, string> = { id, encryption: get('encryption') ?? 'none' };
  const flow = get('flow');
  if (flow) user.flow = flow;

  const security = get('security') ?? 'none';
  const serverName = get('sni') ?? host;
  const fingerprint = get('fp');
  const stream: Record<string, unknown> = { network: 'tcp', security };
  if (security === 'reality') {
    const publicKey = get('pbk');
    if (!publicKey) throw new Error('Reality 节点缺少 pbk（公钥）');
    const reality: Record<string, string> = {
      serverName,
      fingerprint: fingerprint ?? 'chrome',
      publicKey,
    };
    const shortId = get('sid');
    if (shortId) reality.shortId = shortId;
    const spiderX = get('spx');
    if (spiderX) reality.spiderX = spiderX;
    const verify = get('pqv');
    if (verify) reality.mldsa65Verify = verify;
    stream.realitySettings = reality;
  } else if (security === 'tls') {
    const tls: Record<string, unknown> = { serverName };
    if (fingerprint) tls.fingerprint = fingerprint;
    const alpn = get('alpn');
    if (alpn) tls.alpn = alpn.split(',').map((s) => s.trim());
    const insecure = get('allowInsecure');
    if (insecure === '1' || insecure === 'true') tls.allowInsecure = true;
    stream.tlsSettings = tls;
  } else if (security !== 'none') {
    throw new Error(`不支持 security=${security}`);
  }

  return {
    kind: 'vless',
    outbound: {
      protocol: 'vless',
      settings: { vnext: [{ address: host, port, users: [user] }] },
      streamSettings: stream,
    },
    summary: `vless · ${host}:${port}${security === 'none' ? '' : ` · ${security}`}`,
  };
}

/** Full xray config: one local SOCKS inbound that sends everything out through `outbound`. */
export function xrayConfig(outbound: Record<string, unknown>, port: number): string {
  return JSON.stringify({
    // No access log: one line per connection would bury the errors shown on the admin page.
    log: { loglevel: 'warning', access: 'none' },
    inbounds: [
      {
        listen: '127.0.0.1',
        port,
        protocol: 'socks',
        settings: { auth: 'noauth', udp: false },
      },
    ],
    outbounds: [outbound],
  });
}
