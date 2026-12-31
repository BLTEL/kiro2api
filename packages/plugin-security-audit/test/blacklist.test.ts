import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HashBlacklist } from '../src/blacklist.js';

const tempDirs: string[] = [];

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-audit-bl-'));
  tempDirs.push(dir);
  return path.join(dir, 'blocked.db');
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('HashBlacklist', () => {
  it('keeps entries in memory when no file is configured', () => {
    const blacklist = new HashBlacklist({ filePath: '' });
    blacklist.add('aaaaaaaaaaaa', 'hate');
    expect(blacklist.has('aaaaaaaaaaaa')).toBe(true);
    expect(blacklist.category('aaaaaaaaaaaa')).toBe('hate');
    expect(blacklist.has('bbbbbbbbbbbb')).toBe(false);
    blacklist.add('aaaaaaaaaaaa', 'violence');
    expect(blacklist.category('aaaaaaaaaaaa')).toBe('hate');
    expect(blacklist.size).toBe(1);
    blacklist.close();
  });

  it('persists entries across restarts', () => {
    const file = tempFile();
    const first = new HashBlacklist({ filePath: file });
    first.add('111111111111', 'hate');
    first.add('222222222222', 'violence');
    first.close();

    const second = new HashBlacklist({ filePath: file });
    expect(second.has('111111111111')).toBe(true);
    expect(second.category('111111111111')).toBe('hate');
    expect(second.category('222222222222')).toBe('violence');
    expect(second.size).toBe(2);
    second.close();
  });

  it('flushes pending entries when closed without waiting for the timer', () => {
    const file = tempFile();
    const first = new HashBlacklist({ filePath: file });
    first.add('333333333333', 'hate');
    first.close();

    const second = new HashBlacklist({ filePath: file });
    expect(second.has('333333333333')).toBe(true);
    second.close();
  });

  it('writes pending entries in batches every 5 seconds', () => {
    vi.useFakeTimers();
    const file = tempFile();
    const first = new HashBlacklist({ filePath: file });
    first.add('444444444444', 'hate');

    const before = new HashBlacklist({ filePath: file });
    expect(before.has('444444444444')).toBe(false);
    before.close();

    vi.advanceTimersByTime(5_000);

    const after = new HashBlacklist({ filePath: file });
    expect(after.has('444444444444')).toBe(true);
    after.close();
    first.close();
  });

  it('falls back to memory when the database cannot be opened', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-audit-bad-'));
    tempDirs.push(dir);
    const badFile = path.join(dir, 'no-such-dir-is-a-file');
    fs.writeFileSync(badFile, 'x');
    const warnings: object[] = [];
    const blacklist = new HashBlacklist({
      filePath: path.join(badFile, 'blocked.db'),
      logger: {
        info: () => {},
        warn: (obj) => warnings.push(obj),
        error: () => {},
      },
    });
    expect(warnings.length).toBe(1);
    blacklist.add('555555555555', 'hate');
    expect(blacklist.has('555555555555')).toBe(true);
    blacklist.close();
  });
});
