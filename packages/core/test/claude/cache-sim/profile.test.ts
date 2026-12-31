/**
 * 下游模拟缓存的断点解析与前缀哈希链(issue #4 子项 3)。前五组对应 issue 子项 3 的五条验收,
 * 其后是哈希签名、token 累计和读写拆分的细则。全部是纯函数,不碰账本。
 */
import { describe, expect, it } from 'vitest';
import {
  buildCacheSimProfile,
  type CacheSimProfile,
  cacheSplit,
  findCacheHit,
} from '../../../src/claude/cache-sim/profile.js';

const MODEL = 'claude-opus-5-5';
/** 单独就远超 opus-5.5 的 512 token 阈值。 */
const LONG = 'The quick brown fox jumps over the lazy dog near the riverbank. '.repeat(80);

type Json = Record<string, unknown>;

function profileOf(body: unknown): CacheSimProfile {
  const plan = buildCacheSimProfile(body);
  if (plan.kind !== 'simulate') throw new Error(`expected simulate, got skip: ${plan.reason}`);
  return plan.profile;
}

const hashes = (profile: CacheSimProfile) => profile.positions.map((p) => p.prefixHash);
const contextIndex = (profile: CacheSimProfile) =>
  profile.positions.findIndex((p) => p.kind === 'context');
const lastBlockOf = (profile: CacheSimProfile, message: number) =>
  profile.positions.findLastIndex((p) => p.kind === 'block' && p.messageIndex === message);

const marker = (ttl?: '5m' | '1h') => (ttl ? { type: 'ephemeral', ttl } : { type: 'ephemeral' });
const text = (t: string, cache?: Json) =>
  cache ? { type: 'text', text: t, cache_control: cache } : { type: 'text', text: t };

/** 只有 PNG 头的假图:imageSize 读得出 56×56。 */
function pngBase64(): string {
  const bytes = Buffer.alloc(24);
  bytes.writeUInt32BE(0x89504e47, 0);
  bytes.writeUInt32BE(56, 16);
  bytes.writeUInt32BE(56, 20);
  return bytes.toString('base64');
}

const readTool = {
  name: 'Read',
  description: 'Read a file from disk',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'absolute path' },
      limit: { type: 'number' },
    },
    required: ['path'],
  },
};

/** 三轮对话:user → assistant(text + tool_use)→ user(tool_result)。 */
function threeTurns(lastResultCache?: Json): Json[] {
  const result: Json = { type: 'tool_result', tool_use_id: 't1', content: 'file body' };
  if (lastResultCache) result.cache_control = lastResultCache;
  return [
    { role: 'user', content: LONG },
    {
      role: 'assistant',
      content: [
        text('Reading.'),
        { type: 'tool_use', id: 't1', name: 'Read', input: { path: 'a' } },
      ],
    },
    { role: 'user', content: [result] },
  ];
}

describe('验收 1:工具 schema 键序不同,哈希相同', () => {
  const body = (tools: unknown[]) => ({
    model: MODEL,
    max_tokens: 64,
    tools,
    system: LONG,
    messages: [{ role: 'user', content: 'hi' }],
  });

  it('工具对象和 input_schema 各层的键换序,整条链哈希与 token 都不变', () => {
    const reordered = {
      input_schema: {
        required: ['path'],
        properties: {
          limit: { type: 'number' },
          path: { description: 'absolute path', type: 'string' },
        },
        type: 'object',
      },
      description: 'Read a file from disk',
      name: 'Read',
    };
    const a = profileOf(body([readTool]));
    const b = profileOf(body([reordered]));
    expect(hashes(b)).toEqual(hashes(a));
    expect(b.positions.map((p) => p.cumulativeTokens)).toEqual(
      a.positions.map((p) => p.cumulativeTokens),
    );
  });

  it('schema 内容真变了,哈希从工具位置起就变(上一条不是空测)', () => {
    const changed = {
      ...readTool,
      input_schema: { ...readTool.input_schema, required: ['limit'] },
    };
    const a = profileOf(body([readTool]));
    const b = profileOf(body([changed]));
    expect(b.positions[0]?.prefixHash).not.toBe(a.positions[0]?.prefixHash);
  });
});

describe('验收 2:只改消息上下文时,tools 和 system 段的哈希不变', () => {
  const base: Json = {
    model: MODEL,
    max_tokens: 64,
    tools: [readTool],
    system: [text(LONG), text('Second system block.')],
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    tool_choice: { type: 'auto' },
    messages: [{ role: 'user', content: 'hi' }],
  };
  const image = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: pngBase64() },
  };

  it.each<[string, Json]>([
    ['thinking', { thinking: { type: 'disabled' } }],
    ['effort', { output_config: { effort: 'low' } }],
    ['tool_choice', { tool_choice: { type: 'none' } }],
    ['是否含图', { messages: [{ role: 'user', content: [image, text('hi')] }] }],
  ])('只改 %s:tools / system 位置不变,上下文位置起变', (_name, patch) => {
    const a = profileOf(base);
    const b = profileOf({ ...base, ...patch });
    const ctx = contextIndex(a);
    expect(ctx).toBe(3); // tool, system ×2, context
    expect(contextIndex(b)).toBe(ctx);
    expect(hashes(b).slice(0, ctx)).toEqual(hashes(a).slice(0, ctx));
    expect(b.positions[ctx]?.prefixHash).not.toBe(a.positions[ctx]?.prefixHash);
  });

  it('tool_result 里的图也算含图', () => {
    const withImage = {
      ...base,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [image] }] },
      ],
    };
    const withoutImage = {
      ...withImage,
      messages: [
        ...withImage.messages.slice(0, 2),
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] },
      ],
    };
    const ctx = contextIndex(profileOf(withImage));
    expect(profileOf(withImage).positions[ctx]?.prefixHash).not.toBe(
      profileOf(withoutImage).positions[ctx]?.prefixHash,
    );
  });
});

describe('验收 3:往前第 20 个位置能命中,第 21 个不中', () => {
  const blocks: Json[] = Array.from({ length: 30 }, (_, i) => text(`block ${i}`));
  blocks[29] = text('block 29', marker());
  const setup = () => {
    const profile = profileOf({
      model: MODEL,
      max_tokens: 64,
      system: LONG,
      messages: [
        { role: 'user', content: blocks },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'next' },
      ],
    });
    const p = lastBlockOf(profile, 0);
    const hashAt = (back: number) => profile.positions[p - back]?.prefixHash as string;
    return { profile, p, hashAt };
  };

  it('断点就在第 29 块上', () => {
    const { profile, p } = setup();
    expect(profile.breakpoints).toEqual([{ position: p, ttl: '5m' }]);
  });

  it('往前第 20 个位置命中', () => {
    const { profile, p, hashAt } = setup();
    const target = profile.positions[p - 20];
    expect(findCacheHit(profile, (h) => h === hashAt(20))).toEqual({
      position: p - 20,
      prefixHash: hashAt(20),
      tokens: target?.cumulativeTokens,
    });
  });

  it('往前第 21 个位置不中', () => {
    const { profile, hashAt } = setup();
    expect(findCacheHit(profile, (h) => h === hashAt(21))).toBeUndefined();
  });

  it('断点位置本身命中;窗口内取最长的前缀', () => {
    const { profile, p, hashAt } = setup();
    expect(findCacheHit(profile, (h) => h === hashAt(0))?.position).toBe(p);
    const cached = new Set([hashAt(5), hashAt(12)]);
    expect(findCacheHit(profile, (h) => cached.has(h))?.position).toBe(p - 5);
  });
});

describe('验收 4:断点落在最后一条消息上 → 降到 n-1;只有一条消息 → 不写', () => {
  const body = (messages: Json[], extra: Json = {}) => ({
    model: MODEL,
    max_tokens: 64,
    messages,
    ...extra,
  });

  it('最后一条消息上的显式断点降到上一条消息的最后一个位置', () => {
    const profile = profileOf(body(threeTurns(marker())));
    expect(profile.breakpoints).toEqual([{ position: lastBlockOf(profile, 1), ttl: '5m' }]);
  });

  it('顶层 cache_control 落到最后一个可缓存 block,同样降到 n-1,且不额外占位置', () => {
    const plain = profileOf(body(threeTurns()));
    const auto = profileOf(body(threeTurns(), { cache_control: marker('1h') }));
    expect(auto.positions.length).toBe(plain.positions.length);
    expect(hashes(auto)).toEqual(hashes(plain));
    expect(auto.breakpoints).toEqual([{ position: lastBlockOf(auto, 1), ttl: '1h' }]);
  });

  it('同一边界上合并的断点只写一次,取更长的 TTL', () => {
    const messages = threeTurns(marker('5m'));
    const assistant = messages[1] as { content: Json[] };
    const last = assistant.content[1] as Json;
    last.cache_control = marker('1h');
    const profile = profileOf(body(messages));
    expect(profile.breakpoints).toEqual([{ position: lastBlockOf(profile, 1), ttl: '1h' }]);
  });

  it('只有一条消息:显式断点和顶层断点都不写', () => {
    const one = [{ role: 'user', content: [text(LONG, marker())] }];
    expect(profileOf(body(one)).breakpoints).toEqual([]);
    const plain = [{ role: 'user', content: LONG }];
    expect(profileOf(body(plain, { cache_control: marker() })).breakpoints).toEqual([]);
  });

  it('只有一条消息时,system 上的断点照常写', () => {
    const profile = profileOf(
      body([{ role: 'user', content: 'hi' }], { system: [text(LONG, marker())] }),
    );
    expect(profile.breakpoints).toEqual([{ position: 0, ttl: '5m' }]);
  });

  it('累计 token 低于模型阈值的断点丢弃', () => {
    const short = profileOf(
      body(
        [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'ok' },
          { role: 'user', content: 'next' },
        ],
        { system: [text('Short system.', marker())] },
      ),
    );
    expect(short.positions[0]?.cumulativeTokens).toBeLessThan(short.minCacheableTokens);
    expect(short.breakpoints).toEqual([]);
  });

  /** Anthropic 允许的 effort-only 中途 system 消息:没有任何 block。 */
  const effortOnly = { role: 'system', content: [], output_config: { effort: 'low' } };

  it('末尾是没有 block 的消息时,按最后一条有 block 的消息做 n-1', () => {
    const profile = profileOf(body([...threeTurns(marker()), effortOnly]));
    expect(profile.breakpoints).toEqual([{ position: lastBlockOf(profile, 1), ttl: '5m' }]);
    expect(cacheSplit(profile, undefined).inputTokens).toBeGreaterThan(0);
  });

  it('末尾是没有 block 的消息、有 block 的只有一条时,不写', () => {
    const one = [{ role: 'user', content: [text(LONG, marker())] }, effortOnly];
    expect(profileOf(body(one)).breakpoints).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["content: ''", ''],
    ["[{type:'text',text:''}]", [text('')]],
    ['[]', []],
  ])('末尾 system 消息是 %s(converter 会丢掉):n-1 落在上一条有内容的消息上', (_name, content) => {
    const profile = profileOf(body([...threeTurns(marker()), { role: 'system', content }]));
    expect(profile.breakpoints).toEqual([{ position: lastBlockOf(profile, 1), ttl: '5m' }]);
    expect(cacheSplit(profile, undefined).inputTokens).toBeGreaterThan(0);
  });

  it('末尾 system 消息只有空白字符:converter 照样保留,算有内容', () => {
    const profile = profileOf(body([...threeTurns(marker()), { role: 'system', content: ' ' }]));
    expect(profile.breakpoints).toEqual([{ position: lastBlockOf(profile, 2), ttl: '5m' }]);
  });
});

describe('验收 5:不合法的断点组合 → 不模拟,不抛错', () => {
  const ok = (extra: Json = {}, messages: Json[] = threeTurns()) => ({
    model: MODEL,
    max_tokens: 64,
    system: [text(LONG)],
    messages,
    ...extra,
  });
  const sys = (...ttls: ('5m' | '1h')[]) => ({
    system: ttls.map((ttl, i) => text(`${LONG} ${i}`, marker(ttl))),
  });

  it.each<[string, unknown, string]>([
    [
      'type 不是 ephemeral',
      ok({ system: [text(LONG, { type: 'persistent' })] }),
      'invalid_cache_control',
    ],
    [
      'ttl 不认识',
      ok({ system: [text(LONG, { type: 'ephemeral', ttl: '10m' })] }),
      'invalid_cache_control',
    ],
    [
      '顶层 cache_control 不合法',
      ok({ cache_control: { type: 'ephemeral', ttl: '2h' } }),
      'invalid_cache_control',
    ],
    [
      '工具上的 cache_control 不合法',
      ok({ tools: [{ ...readTool, cache_control: 'yes' }] }),
      'invalid_cache_control',
    ],
    ['5 个显式断点', ok(sys('5m', '5m', '5m', '5m', '5m')), 'too_many_breakpoints'],
    [
      '4 个显式断点 + 顶层断点落在别处',
      ok({ ...sys('5m', '5m', '5m', '5m'), cache_control: marker() }),
      'too_many_breakpoints',
    ],
    ['5m 在 1h 前', ok(sys('5m', '1h')), 'ttl_order'],
    ['显式 5m 后面接顶层 1h', ok({ ...sys('5m'), cache_control: marker('1h') }), 'ttl_order'],
    [
      '最后一个 block 的显式 TTL 与顶层不同',
      ok({ cache_control: marker('1h') }, threeTurns(marker('5m'))),
      'ttl_conflict',
    ],
    [
      'thinking 块上打 cache_control',
      ok({}, [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 't', signature: 's', cache_control: marker() },
            text('a'),
          ],
        },
        { role: 'user', content: 'next' },
      ]),
      'uncacheable_block',
    ],
    [
      '空 text 块上打 cache_control',
      ok({}, [{ role: 'user', content: [text('', marker()), text('hi')] }]),
      'uncacheable_block',
    ],
  ])('%s', (_name, body, reason) => {
    expect(() => buildCacheSimProfile(body)).not.toThrow();
    expect(buildCacheSimProfile(body)).toEqual({ kind: 'skip', reason });
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['字符串', 'hello'],
    ['空对象', {}],
    ['model 不是字符串', { model: 1, messages: [{ role: 'user', content: 'hi' }] }],
    ['messages 不是数组', { model: MODEL, messages: 'hi' }],
    ['messages 为空', { model: MODEL, messages: [] }],
    ['消息不是对象', { model: MODEL, messages: [null] }],
    ['content 是数字', { model: MODEL, messages: [{ role: 'user', content: 5 }] }],
    ['content block 不是对象', { model: MODEL, messages: [{ role: 'user', content: ['hi'] }] }],
    ['tools 不是数组', { model: MODEL, tools: 'x', messages: [{ role: 'user', content: 'hi' }] }],
    ['system 是数字', { model: MODEL, system: 3, messages: [{ role: 'user', content: 'hi' }] }],
  ])('请求体畸形(%s)→ invalid_body', (_name, body) => {
    expect(() => buildCacheSimProfile(body)).not.toThrow();
    expect(buildCacheSimProfile(body)).toEqual({ kind: 'skip', reason: 'invalid_body' });
  });

  it.each([
    'gpt-5.6-sol',
    'auto',
    'kimi-k3',
    'no-such-model',
  ])('非 Claude 模型(%s)→ unsupported_model', (model) => {
    const body = { model, messages: [{ role: 'user', content: 'hi' }] };
    expect(buildCacheSimProfile(body)).toEqual({ kind: 'skip', reason: 'unsupported_model' });
  });

  it('tool_use.input 嵌套过深(序列化会爆栈)→ invalid_body,不抛错', () => {
    let input: Json = { leaf: true };
    for (let i = 0; i < 20_000; i++) input = { a: input };
    const body = {
      model: MODEL,
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Read', input }] },
        { role: 'user', content: 'next' },
      ],
    };
    let plan: unknown;
    expect(() => {
      plan = buildCacheSimProfile(body);
    }).not.toThrow();
    expect(plan).toEqual({ kind: 'skip', reason: 'invalid_body' });
  });

  it('合法组合照常模拟:1h 在 5m 前、最后一块显式 TTL 与顶层相同(顶层不占名额)', () => {
    expect(buildCacheSimProfile(ok(sys('1h', '5m'))).kind).toBe('simulate');
    const fourPlusNoop = ok(
      { ...sys('5m', '5m', '5m'), cache_control: marker('5m') },
      threeTurns(marker('5m')),
    );
    expect(buildCacheSimProfile(fourPlusNoop).kind).toBe('simulate');
  });

  it('顶层断点跳过末尾的 thinking 块,落到前一个可缓存块上', () => {
    const body = ok({ cache_control: marker('1h') }, [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          text('answer', marker('5m')),
          { type: 'thinking', thinking: 't', signature: 's' },
        ],
      },
    ]);
    expect(buildCacheSimProfile(body)).toEqual({ kind: 'skip', reason: 'ttl_conflict' });
  });
});

describe('tool_result 内层 block 上的 cache_control 是断点(计入上限,落在所在 tool_result 的位置)', () => {
  const resultBlock = (inner: Json, own?: Json): Json => {
    const block: Json = { type: 'tool_result', tool_use_id: 't1', content: [inner] };
    if (own) block.cache_control = own;
    return block;
  };
  /** 内层带标记的 tool_result 在第 2 条消息,不是最后一条。 */
  const messages = (result: Json, tail: Json[] = []): Json[] => [
    { role: 'user', content: LONG },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
    { role: 'user', content: [result] },
    ...tail,
  ];
  const later = [
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'next' },
  ];
  const sys = (n: number, ttl?: '5m' | '1h') => ({
    system: Array.from({ length: n }, (_, i) => text(`${LONG} ${i}`, marker(ttl))),
  });
  const plan = (msgs: Json[], extra: Json = {}) =>
    buildCacheSimProfile({ model: MODEL, max_tokens: 64, messages: msgs, ...extra });

  it('内层标记落在所在 tool_result 的位置', () => {
    const result = plan(messages(resultBlock(text('file body', marker('1h'))), later));
    expect(result.kind).toBe('simulate');
    const profile = (result as { profile: CacheSimProfile }).profile;
    expect(profile.breakpoints).toEqual([{ position: lastBlockOf(profile, 2), ttl: '1h' }]);
  });

  it.each<[string, Json[], Json, string]>([
    [
      '4 个 system 标记 + 1 个内层标记',
      messages(resultBlock(text('x', marker())), later),
      sys(4),
      'too_many_breakpoints',
    ],
    [
      '内层 ttl 不认识',
      messages(resultBlock(text('x', { type: 'ephemeral', ttl: '2h' })), later),
      {},
      'invalid_cache_control',
    ],
    [
      '内层空 text 块带标记',
      messages(resultBlock(text('', marker())), later),
      {},
      'uncacheable_block',
    ],
    [
      '内层 5m 在外层 1h 前',
      messages(resultBlock(text('x', marker('5m')), marker('1h')), later),
      {},
      'ttl_order',
    ],
    [
      '3 个 system 标记 + 最后一块的内层标记 + 顶层标记(顶层不与内层合并)',
      messages(resultBlock(text('x', marker()))),
      { ...sys(3), cache_control: marker() },
      'too_many_breakpoints',
    ],
  ])('%s', (_name, msgs, extra, reason) => {
    expect(plan(msgs, extra)).toEqual({ kind: 'skip', reason });
  });

  it('内层和外层都标在同一个 tool_result 上:各占一个名额,写入只写一次', () => {
    const result = plan(
      messages(resultBlock(text('x', marker('1h')), marker('1h')), later),
      sys(2, '1h'),
    );
    expect(result.kind).toBe('simulate');
    const profile = (result as { profile: CacheSimProfile }).profile;
    expect(profile.breakpoints.filter((b) => b.position === lastBlockOf(profile, 2))).toEqual([
      { position: lastBlockOf(profile, 2), ttl: '1h' },
    ]);
    expect(plan(messages(resultBlock(text('x', marker()), marker()), later), sys(3))).toEqual({
      kind: 'skip',
      reason: 'too_many_breakpoints',
    });
  });
});

describe('哈希签名', () => {
  const body = (extra: Json = {}) => ({
    model: MODEL,
    max_tokens: 64,
    tools: [readTool],
    system: [text(LONG)],
    messages: threeTurns(),
    ...extra,
  });

  it('cache_control 不进签名:标记挪位置,链不变', () => {
    const plain = profileOf(body());
    const marked = profileOf(
      body({
        tools: [{ ...readTool, cache_control: marker('1h') }],
        system: [text(LONG, marker('1h'))],
        messages: threeTurns(marker()),
      }),
    );
    expect(hashes(marked)).toEqual(hashes(plain));
  });

  it('tool_result 内层 block 上的 cache_control 也不进签名', () => {
    const inner = (cache?: Json) => [
      ...threeTurns().slice(0, 2),
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: [text('file body', cache)] }],
      },
    ];
    expect(hashes(profileOf(body({ messages: inner(marker()) })))).toEqual(
      hashes(profileOf(body({ messages: inner() }))),
    );
  });

  it('跳过 x-anthropic-billing-header: 开头的 system 块', () => {
    const withHeader = (h: string) =>
      profileOf(
        body({ system: [text(`x-anthropic-billing-header: cc_version=1; cch=${h};`), text(LONG)] }),
      );
    const a = withHeader('aaaa');
    expect(hashes(withHeader('bbbb'))).toEqual(hashes(a));
    expect(hashes(a)).toEqual(hashes(profileOf(body())));
  });

  it('system 是字符串且以计费头开头时,只去掉计费头那一行', () => {
    const header = (h: string) => `x-anthropic-billing-header: cc_version=1; cch=${h};`;
    const withHeader = (rest: string, h = 'aaaa') =>
      profileOf(body({ system: `${header(h)}\n${rest}` }));
    const a = withHeader(LONG);
    expect(a.positions[1]?.kind).toBe('system');
    expect(a.positions[1]?.tokens).toBeGreaterThan(512);
    expect(withHeader(`${LONG} changed`).positions[1]?.prefixHash).not.toBe(
      a.positions[1]?.prefixHash,
    );
    expect(hashes(withHeader(LONG, 'bbbb'))).toEqual(hashes(a));
    expect(hashes(a)).toEqual(hashes(profileOf(body({ system: LONG }))));
  });

  it('system 块里计费头后面还有内容时,同样只去掉那一行', () => {
    const block = `x-anthropic-billing-header: cch=1;\n${LONG}`;
    expect(hashes(profileOf(body({ system: [text(block)] })))).toEqual(hashes(profileOf(body())));
  });

  it('模型名进哈希;同一上游模型的不同写法共用一条链', () => {
    const opus = profileOf(body());
    expect(profileOf(body({ model: 'claude-sonnet-5-5' })).positions[0]?.prefixHash).not.toBe(
      opus.positions[0]?.prefixHash,
    );
    expect(hashes(profileOf(body({ model: 'claude-opus-5-5-thinking' })))).toEqual(hashes(opus));
  });

  it('字符串 content 与单个 text block 等价;system 字符串与单个 text 块等价', () => {
    const a = profileOf({
      model: MODEL,
      system: LONG,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const b = profileOf({
      model: MODEL,
      system: [text(LONG)],
      messages: [{ role: 'user', content: [text('hi')] }],
    });
    expect(hashes(b)).toEqual(hashes(a));
  });

  it('同样内容换了 role,哈希不同', () => {
    const u = profileOf({ model: MODEL, messages: [{ role: 'user', content: 'same' }] });
    const a = profileOf({
      model: MODEL,
      messages: [
        { role: 'user', content: 'x' },
        { role: 'assistant', content: 'same' },
      ],
    });
    expect(a.positions.at(-1)?.prefixHash).not.toBe(u.positions.at(-1)?.prefixHash);
  });

  it('位置顺序:tools → system → 上下文 → 每个 content block', () => {
    const profile = profileOf(body());
    expect(profile.positions.map((p) => p.kind)).toEqual([
      'tool',
      'system',
      'context',
      'block',
      'block',
      'block',
      'block',
    ]);
    expect(profile.positions.map((p) => p.messageIndex)).toEqual([
      undefined,
      undefined,
      undefined,
      0,
      1,
      1,
      2,
    ]);
    expect(profile.model).toBe('claude-opus-5.5');
    expect(profile.minCacheableTokens).toBe(512);
  });
});

describe('只有计费头的 system 块上的 cache_control:照常校验和计数,落在前面最近的位置', () => {
  const billing = (cache?: Json) => text('x-anthropic-billing-header: cch=1;', cache);
  const body = (system: Json[], extra: Json = {}) => ({
    model: MODEL,
    max_tokens: 64,
    system,
    messages: threeTurns(),
    ...extra,
  });
  const longTool = { ...readTool, description: LONG };
  const sysMarkers = (n: number, ttl?: '5m' | '1h') =>
    Array.from({ length: n }, (_, i) => text(`${LONG} ${i}`, marker(ttl)));

  it.each<[string, unknown, string]>([
    [
      'ttl 不认识',
      body([text(LONG), billing({ type: 'ephemeral', ttl: '2h' })]),
      'invalid_cache_control',
    ],
    ['type 不对', body([text(LONG), billing({ type: 'persistent' })]), 'invalid_cache_control'],
    [
      '占名额:4 个 system 标记 + 计费头标记',
      body([...sysMarkers(4), billing(marker())]),
      'too_many_breakpoints',
    ],
    [
      '参与顺序校验:前面 5m、计费头 1h',
      body([text(LONG, marker('5m')), billing(marker('1h'))]),
      'ttl_order',
    ],
  ])('%s', (_name, request, reason) => {
    expect(buildCacheSimProfile(request)).toEqual({ kind: 'skip', reason });
  });

  it('落在它前面最近的位置上', () => {
    const profile = profileOf(body([text(LONG), billing(marker('1h'))]));
    expect(profile.breakpoints).toEqual([{ position: 0, ttl: '1h' }]);
  });

  it('system 只有这一块时落在最后一个工具上', () => {
    const profile = profileOf(body([billing(marker())], { tools: [longTool] }));
    expect(profile.positions[0]?.kind).toBe('tool');
    expect(profile.breakpoints).toEqual([{ position: 0, ttl: '5m' }]);
  });

  it('前面没有位置(没有 tools,system 只有这一块):只校验和计数,不写入', () => {
    expect(profileOf(body([billing(marker())])).breakpoints).toEqual([]);
    expect(buildCacheSimProfile(body([billing({ type: 'ephemeral', ttl: '2h' })]))).toEqual({
      kind: 'skip',
      reason: 'invalid_cache_control',
    });
    const fourMore = body([billing(marker('1h'))], {
      messages: [
        { role: 'user', content: [text(LONG, marker('1h'))] },
        { role: 'assistant', content: [text('a', marker('1h')), text('b', marker('1h'))] },
        { role: 'user', content: [text('c', marker('1h'))] },
      ],
    });
    expect(buildCacheSimProfile(fourMore)).toEqual({
      kind: 'skip',
      reason: 'too_many_breakpoints',
    });
  });

  it('不改变哈希链:带不带标记,位置和哈希都一样', () => {
    const plain = profileOf(body([text(LONG), billing()]));
    const marked = profileOf(body([text(LONG), billing(marker('1h'))]));
    expect(hashes(marked)).toEqual(hashes(plain));
  });
});

describe('token 累计', () => {
  it('每个位置的累计 = 前缀之和,总量 = 最后一个位置的累计;上下文位置不计 token', () => {
    const profile = profileOf({
      model: MODEL,
      tools: [readTool],
      system: LONG,
      messages: threeTurns(),
    });
    let sum = 0;
    for (const position of profile.positions) {
      sum += position.tokens;
      expect(position.cumulativeTokens).toBe(sum);
    }
    expect(profile.totalTokens).toBe(sum);
    expect(profile.positions[contextIndex(profile)]?.tokens).toBe(0);
    expect(profile.positions[1]?.tokens).toBeGreaterThan(512);
  });
});

describe('cacheSplit', () => {
  const twoBreakpoints = () =>
    profileOf({
      model: MODEL,
      system: [text(LONG, marker('1h'))],
      messages: [
        { role: 'user', content: LONG },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [text('next question', marker())] },
      ],
    });

  it('没命中:写入到最后一个断点,其余记 input', () => {
    const profile = twoBreakpoints();
    const last = profile.breakpoints.at(-1)?.position as number;
    const written = profile.positions[last]?.cumulativeTokens as number;
    expect(cacheSplit(profile, undefined)).toEqual({
      inputTokens: profile.totalTokens - written,
      cacheReadTokens: 0,
      cacheWriteTokens: written,
    });
  });

  it('命中 system 断点:读取到命中位置,写入补到最后一个断点', () => {
    const profile = twoBreakpoints();
    expect(profile.breakpoints.map((b) => b.ttl)).toEqual(['1h', '5m']);
    const hit = findCacheHit(profile, (h) => h === profile.positions[0]?.prefixHash);
    expect(hit?.position).toBe(0);
    const last = profile.breakpoints.at(-1)?.position as number;
    const upTo = profile.positions[last]?.cumulativeTokens as number;
    const split = cacheSplit(profile, hit);
    expect(split.cacheReadTokens).toBe(hit?.tokens);
    expect(split.cacheWriteTokens).toBe(upTo - (hit?.tokens as number));
    expect(split.inputTokens + split.cacheReadTokens + split.cacheWriteTokens).toBe(
      profile.totalTokens,
    );
    expect(split.inputTokens).toBeGreaterThan(0);
  });

  it('没有断点:全部记 input', () => {
    const none = profileOf({ model: MODEL, messages: threeTurns() });
    expect(none.breakpoints).toEqual([]);
    expect(cacheSplit(none, undefined)).toEqual({
      inputTokens: none.totalTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });
});

describe('多轮对话(Claude Code 形态:system 断点 + 末条消息断点)', () => {
  it('每轮读到上一轮写入的 n-1 边界,本轮新消息记 input', () => {
    const ledger = new Set<string>();
    const system = [text('x-anthropic-billing-header: cch=1;'), text(LONG, marker())];
    const history: Json[] = [];
    const turn = (userText: string) => {
      const messages = [...history, { role: 'user', content: [text(userText, marker())] }];
      const profile = profileOf({ model: MODEL, system, tools: [readTool], messages });
      const hit = findCacheHit(profile, (h) => ledger.has(h));
      const split = cacheSplit(profile, hit);
      for (const { position } of profile.breakpoints) {
        ledger.add(profile.positions[position]?.prefixHash as string);
      }
      history.push(messages.at(-1) as Json, {
        role: 'assistant',
        content: [text(`answer to ${userText}`)],
      });
      return { profile, hit, split };
    };

    const first = turn('first question');
    expect(first.hit).toBeUndefined();
    expect(first.profile.breakpoints).toEqual([{ position: 1, ttl: '5m' }]); // system only

    const second = turn('second question');
    expect(second.hit?.position).toBe(1);
    const third = turn('third question');
    const lastWritten = second.profile.breakpoints.at(-1)?.position as number;
    expect(third.hit?.prefixHash).toBe(second.profile.positions[lastWritten]?.prefixHash);
    expect(third.split.inputTokens).toBeGreaterThan(0);
    expect(third.split.cacheReadTokens).toBe(
      second.profile.positions[lastWritten]?.cumulativeTokens,
    );
  });
});

describe('往回查的计数:连续 tool_use、连续 tool_result 各算一个位置(按 Anthropic 文档)', () => {
  const toolUses = (turn: number): Json[] =>
    Array.from({ length: 15 }, (_, i) => ({
      type: 'tool_use',
      id: `t${turn}-${i}`,
      name: 'Read',
      input: { path: `/f/${turn}/${i}` },
    }));
  const toolResults = (turn: number, cache?: Json): Json[] =>
    Array.from({ length: 15 }, (_, i) => {
      const block: Json = {
        type: 'tool_result',
        tool_use_id: `t${turn}-${i}`,
        content: `body ${turn}-${i}`,
      };
      if (cache && i === 14) block.cache_control = cache;
      return block;
    });
  const request = (messages: Json[]) => profileOf({ model: MODEL, system: LONG, messages });

  it('一轮 15 个并行 tool_use + 15 个 tool_result,下一轮往回能查到上一轮的写入点', () => {
    const turn1: Json[] = [
      { role: 'user', content: LONG },
      { role: 'assistant', content: [text('Reading files.'), ...toolUses(1)] },
    ];
    const first = request([...turn1, { role: 'user', content: toolResults(1, marker()) }]);
    const written = lastBlockOf(first, 1);
    expect(first.breakpoints).toEqual([{ position: written, ttl: '5m' }]);
    const ledger = new Set([first.positions[written]?.prefixHash]);

    const second = request([
      ...turn1,
      { role: 'user', content: toolResults(1) },
      { role: 'assistant', content: [text('Reading more.'), ...toolUses(2)] },
      { role: 'user', content: toolResults(2, marker()) },
    ]);
    const from = lastBlockOf(second, 3);
    expect(second.breakpoints).toEqual([{ position: from, ttl: '5m' }]);
    // 按块数是 31 步(15 个 tool_use + 1 个 text + 15 个 tool_result),合并后是 3 步
    expect(from - written).toBe(31);
    expect(findCacheHit(second, (h) => ledger.has(h))).toEqual({
      position: written,
      tokens: first.positions[written]?.cumulativeTokens,
      prefixHash: first.positions[written]?.prefixHash,
    });
  });

  it('文字块和 tool_use 交替时每块各算一个:第 20 个命中,第 21 个不中', () => {
    const alternating: Json[] = Array.from({ length: 30 }, (_, i) =>
      i % 2 === 0
        ? text(`step ${i}`)
        : { type: 'tool_use', id: `a${i}`, name: 'Read', input: { i } },
    );
    alternating[29] = { ...(alternating[29] as Json), cache_control: marker() };
    const profile = request([
      { role: 'user', content: LONG },
      { role: 'assistant', content: alternating },
      { role: 'user', content: 'next' },
    ]);
    const p = lastBlockOf(profile, 1);
    expect(profile.breakpoints).toEqual([{ position: p, ttl: '5m' }]);
    const hashAt = (back: number) => profile.positions[p - back]?.prefixHash as string;
    expect(findCacheHit(profile, (h) => h === hashAt(20))?.position).toBe(p - 20);
    expect(findCacheHit(profile, (h) => h === hashAt(21))).toBeUndefined();
  });
});
