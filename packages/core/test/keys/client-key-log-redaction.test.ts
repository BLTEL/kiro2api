/**
 * 守卫:客户端 Key 的明文不进任何日志(pino 业务日志与 /admin 请求日志)。
 *
 * 走一遍会碰到 Key 的路径:新建、鉴权成功(流式 / 非流式)、带错 Key、停用的 Key、超限、轮换后
 * 用旧 Key、Key 文件写失败。期间截下所有日志调用的参数和请求日志的每一行,任何一处出现明文
 * (或其中 12 个字符以上的片段)就失败。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientKeyStore } from '../../src/keys/client-key-store.js';
import { logger } from '../../src/shared/logger.js';
import {
  billedRoutes,
  buildClientKeysApp,
  type ClientKeysApp,
} from '../helpers/client-keys-app.js';

let lines: string[] = [];
let h: ClientKeysApp | undefined;

function record(...args: unknown[]): void {
  lines.push(
    args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' '),
  );
}

beforeEach(() => {
  lines = [];
  const fake = Object.fromEntries(
    ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map((l) => [l, record]),
  );
  vi.spyOn(logger, 'child').mockReturnValue(fake as unknown as ReturnType<typeof logger.child>);
  for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
    vi.spyOn(logger, level).mockImplementation(record as never);
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});

/** The key itself and every 12-character piece of it. */
function fragments(plaintext: string): string[] {
  const out = [plaintext];
  for (let i = 0; i + 12 <= plaintext.length; i += 4) out.push(plaintext.slice(i, i + 12));
  return out;
}

describe('client key plaintext never reaches the logs', () => {
  it('through auth, refusal, rotation and a failed key-file write', async () => {
    h = await buildClientKeysApp();
    const store = h.store;
    if (!store) throw new Error('no store');
    const live = store.create({ name: 'live' });
    const off = store.create({ name: 'off' });
    store.patch(off.key.id, { enabled: false });
    const capped = store.create({ name: 'capped', creditLimit: 0 });
    const secrets = [live.plaintext, off.plaintext, capped.plaintext];

    const send = (key: string, stream: boolean) =>
      Promise.all(
        billedRoutes().map(({ url, payload }) =>
          h?.app.inject({
            method: 'POST',
            url,
            headers: { 'content-type': 'application/json', 'x-api-key': key },
            payload: { ...payload, stream },
          }),
        ),
      );
    for (const stream of [false, true]) {
      await send(live.plaintext, stream);
      await send(`${live.plaintext}x`, stream);
      await send(off.plaintext, stream);
      await send(capped.plaintext, stream);
    }
    const rotated = store.rotate(live.key.id) as string;
    secrets.push(rotated);
    await send(live.plaintext, false);
    await send(rotated, false);

    // Key 文件写失败:父路径是个普通文件
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'client-keys-blocked-'));
    fs.writeFileSync(path.join(dir, 'blocker'), '');
    const broken = new ClientKeyStore(path.join(dir, 'blocker', 'client-keys.json'));
    broken.load();
    secrets.push(broken.create({ name: 'unsaved' }).plaintext);
    fs.rmSync(dir, { recursive: true, force: true });

    // 确认真的截到了日志(鉴权失败、写文件失败都会打)
    expect(lines.some((l) => l.includes('authentication failed'))).toBe(true);
    expect(lines.some((l) => l.includes('client key store write failed'))).toBe(true);
    expect(h.entries.length).toBeGreaterThan(0);

    const haystacks = [...lines, ...h.entries.map((e) => JSON.stringify(e))];
    for (const secret of secrets) {
      for (const piece of fragments(secret)) {
        const hit = haystacks.find((s) => s.includes(piece));
        expect(hit, `key fragment found in: ${hit?.slice(0, 200)}`).toBeUndefined();
      }
    }
  });
});
