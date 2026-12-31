/**
 * The `audit` column of the admin request log (issue #5 子项 1): stored and read back,
 * added to a log created before it existed, carried over from the request draft.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  entryFromDraft,
  type NewRequestLogEntry,
  RequestLogStore,
} from '../../src/request-log/store.js';
import type { RequestLogDraft } from '../../src/shared/request-log.js';

function entry(over: Partial<NewRequestLogEntry> = {}): NewRequestLogEntry {
  return {
    ts: 1_000,
    reqId: 'aaaa0001',
    method: 'POST',
    path: '/claude/v1/messages',
    stream: false,
    status: 200,
    durationMs: 10,
    meteringLost: false,
    emptyAttempts: 0,
    clientDisconnected: false,
    ...over,
  };
}

describe('request log audit column', () => {
  let dir: string;
  let store: RequestLogStore | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reqlog-audit-'));
  });
  afterEach(() => {
    store?.close();
    store = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips the audit value; rows without one read back unset', () => {
    store = new RequestLogStore(path.join(dir, 'requests.db'));
    store.insert(entry({ ts: 1, reqId: 'plain' }));
    store.insert(entry({ ts: 2, reqId: 'rejected', status: 400, audit: 'reject:keyword' }));
    const items = store.list({}, 10, 0).items;
    expect(items.map((i) => [i.reqId, i.audit])).toEqual([
      ['rejected', 'reject:keyword'],
      ['plain', undefined],
    ]);
  });

  it('adds the column to a request log created before it existed', () => {
    const file = path.join(dir, 'before-audit.db');
    new RequestLogStore(file).close();
    const old = new Database(file);
    old.exec('ALTER TABLE requests DROP COLUMN audit');
    old.exec(
      "INSERT INTO requests (ts, req_id, method, path, stream, status, duration_ms) VALUES (1, 'legacy', 'POST', '/x', 0, 200, 5)",
    );
    old.close();

    store = new RequestLogStore(file);
    store.insert(entry({ ts: 2, reqId: 'fresh', audit: 'allow:clean' }));
    const items = store.list({}, 10, 0).items;
    expect(items.map((i) => [i.reqId, i.audit])).toEqual([
      ['fresh', 'allow:clean'],
      ['legacy', undefined],
    ]);
  });

  it('entryFromDraft carries the audit value', () => {
    const base: RequestLogDraft = {
      reqId: 'r',
      startedAt: 10_000,
      method: 'POST',
      path: '/openai/v1/responses',
      clientIp: '1.2.3.4',
      stream: true,
      accountIds: [],
      handlerDone: true,
      finishedAt: 10_500,
      statusCode: 400,
    };
    expect(entryFromDraft({ ...base, audit: 'reject:kw' }, () => undefined).audit).toBe(
      'reject:kw',
    );
    expect(entryFromDraft(base, () => undefined).audit).toBeUndefined();
  });
});
