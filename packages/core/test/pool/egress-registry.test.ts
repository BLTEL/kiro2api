import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { egressHttp, egressIds, egressUsable, resetEgress } from '../../src/kiro/egress.js';
import { parseEgressLink, xrayConfig } from '../../src/pool/egress-link.js';
import { EgressRegistry, NotFoundError, type XrayFactory } from '../../src/pool/egress-registry.js';

const REALITY =
  'vless://d481aaf4-0000-4000-8000-016d9caeeb39@sg.example.com:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.example.org&fp=chrome&pbk=PUBKEY&sid=5743&spx=%2F80ff&type=tcp&headerType=none#SG-node';

describe('parseEgressLink', () => {
  it('turns a VLESS Reality link into an xray outbound', () => {
    const link = parseEgressLink(REALITY);
    expect(link.kind).toBe('vless');
    if (link.kind !== 'vless') return;
    expect(link.summary).toBe('vless · sg.example.com:443 · reality');
    expect(link.summary).not.toContain('d481aaf4');
    expect(link.outbound).toEqual({
      protocol: 'vless',
      settings: {
        vnext: [
          {
            address: 'sg.example.com',
            port: 443,
            users: [
              {
                id: 'd481aaf4-0000-4000-8000-016d9caeeb39',
                encryption: 'none',
                flow: 'xtls-rprx-vision',
              },
            ],
          },
        ],
      },
      streamSettings: {
        network: 'tcp',
        security: 'reality',
        realitySettings: {
          serverName: 'www.example.org',
          fingerprint: 'chrome',
          publicKey: 'PUBKEY',
          shortId: '5743',
          spiderX: '/80ff',
        },
      },
    });
    const cfg = JSON.parse(xrayConfig(link.outbound, 20001));
    expect(cfg.inbounds[0]).toMatchObject({ listen: '127.0.0.1', port: 20001, protocol: 'socks' });
    expect(cfg.outbounds).toEqual([link.outbound]);
  });

  it('handles TLS, IPv6 hosts and SOCKS links', () => {
    const tls = parseEgressLink('vless://uuid@[2001:db8::1]:8443?security=tls&alpn=h2,http/1.1');
    expect(tls.kind === 'vless' && tls.outbound.streamSettings).toEqual({
      network: 'tcp',
      security: 'tls',
      tlsSettings: { serverName: '2001:db8::1', alpn: ['h2', 'http/1.1'] },
    });
    const socks = parseEgressLink(' socks5://user:secret@10.0.0.2:1080 ');
    expect(socks).toEqual({
      kind: 'socks',
      url: 'socks5://user:secret@10.0.0.2:1080',
      summary: 'socks · 10.0.0.2:1080',
    });
  });

  it('refuses what it cannot run', () => {
    expect(() => parseEgressLink('hello')).toThrow(/格式不对/);
    expect(() => parseEgressLink('vmess://abc')).toThrow(/不支持 vmess/);
    expect(() => parseEgressLink('vless://uuid@h:443?type=ws')).toThrow(/TCP/);
    expect(() => parseEgressLink('vless://uuid@h:443?security=reality')).toThrow(/pbk/);
    expect(() => parseEgressLink('vless://@h:443')).toThrow(/UUID/);
    expect(() => parseEgressLink('vless://uuid@h')).toThrow(/端口/);
    expect(() => parseEgressLink('socks5://h')).toThrow(/端口/);
  });
});

/** Fake xray: "listens" on a port picked by the test, or fails to start. */
function fakeXray(opts: { fail?: (outbound: Record<string, unknown>) => string | undefined } = {}) {
  const started: { id: string; port: number; stopped: boolean; crash: () => void }[] = [];
  let nextPort = 30000;
  const factory: XrayFactory = (o) => {
    const port = nextPort++;
    const entry = { id: o.id, port, stopped: false, crash: () => o.onDown() };
    return {
      lastError: undefined,
      start: vi.fn(async () => {
        const error = opts.fail?.(o.outbound);
        if (error) throw new Error(error);
        started.push(entry);
        o.onReady(port);
      }),
      stop: vi.fn(() => {
        entry.stopped = true;
      }),
    };
  };
  return { factory, started };
}

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro2api-egress-reg-'));
  file = path.join(dir, 'egress.json');
});

afterEach(() => {
  resetEgress();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('EgressRegistry', () => {
  it('adds a VLESS node through xray and a SOCKS proxy directly, and saves them', async () => {
    const xray = fakeXray();
    const reg = new EgressRegistry(file, { maxSockets: 10, xray: xray.factory });
    await reg.start();
    const a = await reg.add('新加坡1', REALITY);
    const b = await reg.add('家里', 'socks5h://10.0.0.2:1080');

    expect(reg.list().map((r) => [r.name, r.kind, r.ready])).toEqual([
      ['直连', 'direct', true],
      ['新加坡1', 'vless', true],
      ['家里', 'socks', true],
    ]);
    expect(egressIds()).toEqual(['direct', a.id, b.id]);
    expect(xray.started.map((s) => s.id)).toEqual([a.id]);
    expect(egressHttp(a.id).httpsAgent).toBeDefined();

    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.egress.map((r: { name: string }) => r.name)).toEqual(['新加坡1', '家里']);
    expect(saved.egress[0].link).toBe(REALITY);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    reg.stopAll();
  });

  it('checks names, renames without touching the id, and refuses a link that cannot start', async () => {
    const xray = fakeXray({
      fail: (o) => (JSON.stringify(o).includes('bad.example') ? 'xray 启动失败' : undefined),
    });
    const reg = new EgressRegistry(file, { maxSockets: 10, xray: xray.factory });
    await reg.start();
    const a = await reg.add('sg', REALITY);
    await expect(reg.add('SG', 'socks5://h:1')).rejects.toThrow(/已经有/);
    await expect(reg.add('direct', 'socks5://h:1')).rejects.toThrow(/保留/);
    await expect(reg.add('  ', 'socks5://h:1')).rejects.toThrow(/不能为空/);
    await expect(reg.add('x', 'vless://u@bad.example:443')).rejects.toThrow(/启动失败/);
    expect(reg.list()).toHaveLength(2);

    const renamed = await reg.update(a.id, { name: '新加坡' });
    expect(renamed).toMatchObject({ id: a.id, name: '新加坡' });
    await expect(reg.update('nope', { name: 'x' })).rejects.toBeInstanceOf(NotFoundError);
    // A failed link change keeps the old one running.
    await expect(reg.update(a.id, { link: 'vless://u@bad.example:443' })).rejects.toThrow();
    expect(reg.list()[1]?.summary).toBe('vless · sg.example.com:443 · reality');
    expect(xray.started[0]?.stopped).toBe(false);
  });

  it('changing the link swaps the process; removing stops it', async () => {
    const xray = fakeXray();
    const reg = new EgressRegistry(file, { maxSockets: 10, xray: xray.factory });
    await reg.start();
    const a = await reg.add('sg', REALITY);
    const firstAgent = egressHttp(a.id).httpsAgent;

    await reg.update(a.id, { link: 'vless://u@other.example:443' });
    expect(xray.started[0]?.stopped).toBe(true);
    expect(egressHttp(a.id).httpsAgent).not.toBe(firstAgent);
    expect(reg.list()[1]?.summary).toBe('vless · other.example:443');

    // A crash takes it out of rotation until the process is back.
    xray.started[1]?.crash();
    expect(egressUsable(a.id)).toBe(false);

    await reg.remove(a.id);
    expect(xray.started[1]?.stopped).toBe(true);
    expect(egressIds()).toEqual(['direct']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).egress).toEqual([]);
  });

  it('starts saved egresses in file order and keeps one that is down for a retry', async () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        egress: [
          {
            id: 'sgnew',
            name: 'sgnew',
            link: 'vless://u@down.example:443',
            createdAt: '2026-12-01T00:00:00Z',
          },
          {
            id: 'sg',
            name: 'sg',
            link: 'socks5h://10.0.0.3:1080',
            createdAt: '2026-12-01T00:00:01Z',
          },
          { id: 'junk', name: 'junk', link: 'nonsense', createdAt: '2026-12-01T00:00:02Z' },
        ],
      }),
    );
    const xray = fakeXray({
      fail: (o) => (JSON.stringify(o).includes('down.example') ? 'no route' : undefined),
    });
    const reg = new EgressRegistry(file, { maxSockets: 10, xray: xray.factory });
    await reg.start();
    expect(egressIds()).toEqual(['direct', 'sgnew', 'sg']);
    expect(reg.list().map((r) => [r.id, r.ready])).toEqual([
      ['direct', true],
      ['sgnew', false],
      ['sg', true],
    ]);
    expect(egressUsable('sgnew')).toBe(false);
  });
});
