/**
 * 守卫:下游模拟缓存的最小可缓存阈值表(`claude/cache-sim/protocol.ts` 的 `MIN_CACHEABLE_TOKENS`)
 * 与 derived 插件的 `MODEL_CACHE_THRESHOLD`(`plugin-derived/src/derive.ts`)必须逐条一致。
 *
 * issue #4 定的口径是「阈值沿用 derive.ts 那张表」。core 不能 import 插件内部,插件也没导出这张表,
 * 所以 core 只能复制一份;两份没有任何机制绑定,改了一边另一边不会报错,只会让模拟缓存和 credit
 * 反演对「多短的 prompt 不缓存」各说各话。这里读 derive.ts 源码文本抽出表项来比,手法同
 * `usage-meta-contract.test.ts`:读源码而非跑代码。兜底值(表外模型)也一起钉住。
 *
 * 另钉一条:catalog 里的 Claude 模型都要在表里。漏配不会让请求失败,只会静默按兜底 1024 判阈值,
 * 和 `derived-price-coverage.test.ts` 防的是同一类漏改。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  cacheThresholdKey,
  DEFAULT_MIN_CACHEABLE_TOKENS,
  MIN_CACHEABLE_TOKENS,
} from '../../src/claude/cache-sim/protocol.js';
import { mapModel } from '../../src/claude/converter.js';
import { MODELS } from '../../src/claude/models-catalog.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = join(HERE, '..', '..', '..', '..');
const DERIVE_SRC = readFileSync(join(REPO, 'packages/plugin-derived/src/derive.ts'), 'utf8');

function deriveTable(): Map<string, number> {
  const block = /const MODEL_CACHE_THRESHOLD\b[^=]*=\s*new Map\(\[([\s\S]*?)\]\);/.exec(DERIVE_SRC);
  if (!block) throw new Error('MODEL_CACHE_THRESHOLD not found in derive.ts');
  const entries = new Map<string, number>();
  for (const [, model, tokens] of (block[1] as string).matchAll(/\['([^']+)',\s*([\d_]+)\]/g)) {
    entries.set(model as string, Number((tokens as string).replaceAll('_', '')));
  }
  return entries;
}

describe('模拟缓存阈值表 ↔ derive.ts', () => {
  it('抽得出 derive.ts 的表(正则失效时先红在这里)', () => {
    expect(deriveTable().size).toBeGreaterThan(5);
  });

  it('逐条一致,不多不少', () => {
    expect(new Map(MIN_CACHEABLE_TOKENS)).toEqual(deriveTable());
  });

  it('表外模型的兜底一致', () => {
    const fallback = /MODEL_CACHE_THRESHOLD\.get\([^)]*\)\s*\?\?\s*([\d_]+)/.exec(DERIVE_SRC);
    expect(fallback, 'derive.ts fallback not found').not.toBeNull();
    expect(DEFAULT_MIN_CACHEABLE_TOKENS).toBe(
      Number((fallback?.[1] as string).replaceAll('_', '')),
    );
  });

  it('catalog 里每个 Claude 模型(mapModel 后的上游 id)在表里都有条目,漏配不静默按兜底', () => {
    const claude = [...new Set(MODELS.map(({ id }) => mapModel(id)))].filter(
      (id): id is string => id?.startsWith('claude-') === true,
    );
    expect(claude.length).toBeGreaterThan(5);
    const missing = claude.filter((id) => !MIN_CACHEABLE_TOKENS.has(cacheThresholdKey(id)));
    expect(missing).toEqual([]);
  });
});
