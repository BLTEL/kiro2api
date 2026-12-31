# 编写 kiro2claude 插件

插件在不改动 core 的前提下,为 kiro2claude 网关扩展额外路由、wire 字段变更与请求前审计。契约由 [`@kiro2claude/plugin-api`](../packages/plugin-api/) 提供。

> 本项目不发布到 npm。获取契约的方式:clone 本仓库后在其 pnpm workspace 内开发(依赖写 `"@kiro2claude/plugin-api": "workspace:*"`),或参照 `packages/plugin-api/` 的契约类型自行实现。

## 快速上手

在 workspace 内新建你的插件包:

```jsonc
// packages/my-plugin/package.json
{
  "name": "my-plugin",
  "type": "module",
  "main": "./dist/index.js",
  "exports": { ".": { "import": "./dist/index.js" } },
  "scripts": { "build": "tsc -p tsconfig.json" },
  "keywords": ["kiro2claude-plugin"],
  "dependencies": {
    "@kiro2claude/plugin-api": "workspace:*"
  },
  "peerDependencies": {
    "fastify": "^5.0.0"
  }
}
```

```ts
// src/index.ts
import { BasePlugin, type PluginContext } from '@kiro2claude/plugin-api';

class MyPlugin extends BasePlugin {
  readonly name = 'my-plugin';
  readonly version = '1.0.0';

  register(ctx: PluginContext) {
    ctx.app.get('/my-route', async () => ({ ok: true }));

    ctx.registerHook.onUsageFinish((event) => {
      event.addExtension('my_namespace', { model: event.model });
    });
  }
}

export default new MyPlugin();
```

再把它加进 `packages/core/package.json` 的 `dependencies`(`"my-plugin": "workspace:*"`)、`pnpm install`、build。loader 经包名 `import`,入口取 `exports` / `main`,没 build 就加载不到(失败只打 warn,见下节)。

## 发现机制

core 启动时只扫描 core 所在的那一个 `node_modules`(开发态 `packages/core/node_modules`,镜像 `/app/node_modules`)的第一层与 `@scope/` 下一层,不递归;`package.json` 带 `kiro2claude-plugin` keyword 的包按包名 `import`。内置插件(`metering` / `derived` / `security-audit`)是 `@kiro2claude/core` 的依赖,走同一条路径被发现,与第三方插件无区别。`KIRO2CLAUDE_PLUGIN_ROOT` 可以换扫描根,但 `import` 仍从 core 自身的位置解析,插件包必须装在 core 解析得到的 `node_modules` 里。

失败隔离到单个插件:import 失败、没有合法默认导出、`apiVersion` 不符、`register()` 抛错,都是打 warn、跳过该插件、其余照常,core 自身的路由始终可用。三个例外:

- `dependsOn` 成环:整次发现失败,打 error,**所有**插件(含内置)都不加载
- `dependsOn` 指向没被发现的插件:只打 warn,依赖方照常加载
- `register()` 中途抛错:抛错前已注册的 hook / 路由不回滚

## 契约面

### Manifest

```ts
interface KiroPlugin {
  readonly name: string;          // 'my-plugin' —— 小写 kebab
  readonly version: string;       // '1.0.0'
  readonly apiVersion: '1.x';     // 必须声明 '1.x' 以接入 1.x host 线
  readonly dependsOn?: readonly string[];   // run-after 约束,拓扑排序
  register(ctx: PluginContext): Promise<void> | void;
}
```

继承 `BasePlugin` 可省去 apiVersion 样板;布尔 env 用导出的 `parseEnvBool` 解析(与 host 同口径)。

### Context

```ts
interface PluginContext {
  readonly app: FastifyInstance;
  readonly logger: PluginLogger;
  readonly env: NodeJS.ProcessEnv;
  readonly apiKey: string;
  readonly registerHook: HookRegistrar;
  getCapability<T = unknown>(name: string): T | undefined;
}
```

### Capability(能力)

Capability 是 host 在不暴露内部类型的前提下提供的命名服务。按字符串名查询,消费方自行校验形状。

| Capability 名 | 形状 | 提供方 |
|---|---|---|
| `'usage-limits'` | `UsageLimitsProvider`(`getUsageLimits(): Promise<UsageSnapshot>`,`limit` / `current`;`resetAt` 当前 host 不填) | core |

### Hooks(钩子)

```ts
interface HookRegistrar {
  onUsageFinish(handler: (event: UsageFinishEvent) => void | Promise<void>): void;
  /** @since 1.1 */
  onRequestAudit?(
    handler: (event: RequestAuditEvent) => RequestAuditDecision | Promise<RequestAuditDecision>,
  ): void;
}
```

`onUsageFinish` 在每次上游响应结束时至多触发一次,在 core 写出 wire usage 之前,插件可读取 meta 键并改写 usage。上游中途报错时,只要已经收到计量帧(流式另含已向客户端提交的情况)也会触发,好让计量插件记账,此时的改写不会上 wire。多个插件按注册顺序(`dependsOn` 拓扑序)依次执行;handler 抛错由 host 捕获,打 warn 后跳过,不影响响应。

### 请求前审计(`onRequestAudit`,1.1 起)

`onRequestAudit` 在每个模型请求发上游之前调用一次:Claude Messages、OpenAI Chat Completions、OpenAI Responses 三个端点,含 `/api/*` 镜像,流式与非流式都算,只带 hosted `web_search` 工具的 Messages 请求也算。调用点在请求体解析、转成统一的 Messages 形状之后,分流式 / 非流式之前(Messages 还在 web_search 分流之前)。

它是可选成员:1.0 的 host 没有它。插件要做特性检测,并且**在检测不到时打一行 warn**——审计插件静默什么都不做,等于审计没生效却看不出来:

```ts
if (ctx.registerHook.onRequestAudit) {
  ctx.registerHook.onRequestAudit(handler);
} else {
  ctx.logger.warn(
    { required_api: 'onRequestAudit' },
    'my-plugin: host 不支持请求前审计钩子(plugin-api < 1.1),本插件不会审计任何请求',
  );
}
```

```ts
interface RequestAuditEvent {
  readonly endpoint: 'messages' | 'chat-completions' | 'responses';
  readonly model: string;                    // 客户端发来的模型名
  readonly upstreamModel: string | undefined; // mapModel 后的上游 id,同 kiro.pricedModel;不认识的模型为 undefined
  readonly stream: boolean;
  readonly reqId: string;                    // 同响应头 x-request-id
  readonly clientKeyId?: string;             // 预留给多客户端 Key,当前 host 恒为 undefined
  readonly lastUserTextBlocks: readonly string[]; // 本轮发给上游的用户文字,见下
}

type RequestAuditDecision =
  | { action: 'allow'; label?: string }
  | { action: 'reject'; status: number; message: string; label: string };
```

`lastUserTextBlocks` 是本轮发给上游的用户文字:最后一条 `assistant` 之后所有 `user` 消息的 text 块,按原顺序、不做改写。host 会把这一串连续的 user 消息合成一轮发给上游,所以全部要审,只看最后一条会被 `[user:"违规内容", user:"无害"]` 这样的请求绕过。字符串内容算一块。工具结果、图片、文档不在里面,所以只有工具结果的那一轮是空数组。system、`role:"system"` 消息、历史轮次、工具定义都不给。请求以 assistant 内容结尾(prefill)时,给的是这段内容之前的那串 user 消息。OpenAI 请求给的是转成 Messages 形状之后的内容;OpenAI 端点上的远程图片(http/https 链接)网关转发不了,会以网关的固定占位文字出现在这里。字段名保留 1.1 的叫法。

`upstreamModel` 为 `undefined` 的请求审计之后会回 400,只有 web_search 分支不看模型、照常发上游,所以它也要审。

host 的执行规则:

- 按注册顺序逐个 `await`,第一个 `reject` 生效,后面的 handler 不再调用。
- handler 抛错,或者返回的不是 `allow` / `reject` 决定:打一行 warn,按放行处理,接着调下一个。
- 单个 handler 10 秒内没给出决定:按放行处理,打一行 warn,接着调下一个;之后再返回的决定不再理会。超时是固定值,不能配置。
- 没有插件注册时,host 不构造事件,请求路径没有额外开销。
- `status` 不在 400–499,或者是 401 / 403 / 408 / 409 / 429,一律改成 400:客户端会把 401 / 403 当成 Key 失效(网关前面接了计费中转时,403 还会让中转站把网关账号停掉),408 / 409 / 429 则会被 SDK 自动重试。
- `message` 原样作为错误文案发给客户端,截到 500 个 code point(和 tool description 的截断口径一致,不会把代理对切成半个),空的换成中性默认文案。文案要中性:不写类别、命中的关键词、哈希或服务名。
- `label` 只进 host 日志,截到 64 个字符,不上 wire。

被拒的请求按端点协议回错误体:Messages 是 `{"error":{"type":"invalid_request_error","message":…}}`,两个 OpenAI 端点是 `{"error":{"message":…,"type":"invalid_request_error","param":null,"code":null}}`。流式请求被拒时还没开始写 SSE,所以回的是同样的 JSON 错误体和状态码。被拒的请求不发上游,也不触发 `onUsageFinish`。

host 记录结论:每请求那一行 `request completed` 日志多一个 `audit` 字段,admin 请求日志多一列 `audit`,取值是 `reject:<label>`,或 `allow`、`allow:<label>[,<label>…]`(放行的 label 按调用顺序,失败的 handler 记 `hook_error`,超时的记 `hook_timeout`);没有插件注册时这个字段不出现。拒绝时另打一行 warn(`request rejected by audit hook`,带插件名、label、状态码),请求日志的错误详情记 `audit_rejected`。host 不记用户原文,插件自己的日志也不要记。

handler 在请求路径上被 `await`,它的耗时直接加到每个请求上;要调外部服务的插件自己设一个比 10 秒短的超时。

**为什么不用 `ctx.app.addHook('preHandler')`**:插件注册时模型路由已经建好,但 Fastify 的 `addHook` 会同步到已有的子作用域,所以根实例上的 preHandler 其实能跑到模型路由(`packages/core/test/routes/request-audit.test.ts` 钉住了这一点)。问题在于它拿到的是各协议的原始请求体,还没校验、没转换,会跑在 health、admin、`/kiro` 等所有路由上,也没有协议对应的错误体和请求日志记录。`onRequestAudit` 把这些交给 host。

### Meta 键

core 把这些约定键写入每个 `UsageFinishEvent`。插件用 `event.getMeta(key)` 读取:

| 键 | 类型 | 说明 |
|---|---|---|
| `kiro.inputTokens` | number | 最终输入 token 数:上游 contextUsage 还原值(含本轮输出),拿不到时为本地估算,见 `event.inputTokensSource` |
| `kiro.outputTokens` | number | 可见输出的本地估算 |
| `kiro.creditsUsed` | number? | 上游 `meteringEvent` 帧的 `usage`(credit) |
| `kiro.pricedModel` | string | 上游实际计费的模型 id(core `mapModel` 映射后,如 `claude-opus-4.6` / `gpt-5.6-sol`);客户端原名见 `event.model` |
| `kiro.upstreamRaw` | unknown? | 完整上游计量 payload,给高级插件 |
| `kiro.meteringMissing` | boolean | 上游**已扣费**但计量帧没到 → `creditsUsed` 为空却确实花了钱 |

`?` 表示**值**可能是 `undefined`,不表示键会缺席。

这张表就是契约本身:core 侧有静态守卫(`packages/core/test/static/usage-meta-contract.test.ts`)把它与实际写入的键钉在一起,表里没有的键 core 不会产出。

**`kiro.meteringMissing` 怎么用**:`creditsUsed` 为空有两种成因——真·空响应(本就没有 credit,静默跳过是对的)与「上游算了账、网关没收到账单」。只有后者是漏账,这个键把两者分开。注意它度量的是「有产出但没拿到计量帧」,并**不等于**「有 credit 没记账」的全集,口径偏差(哪些情况多报、哪些漏报)见 core 侧 `isMeteringLost` 的头注释。

**`event.listMetaKeys()`** 返回本次事件上所有已填充的键。**有键 ≠ 有值**:core 每次都会写入全部约定键,读不到数据时表现为**值**是 `undefined`,而不是键消失。判断可用性一律用 `getMeta(k) === undefined`,不要用 `listMetaKeys().includes(k)`——后者恒为真。`listMetaKeys()` 的用途是调试,以及探测更高版本 host 新增的键。

### Wire 改写

两个语义不同的 API,按意图选用:

```ts
// 给 usage payload 加一个带命名空间的扩展字段。
// host 不裁决归属:同一 namespace 多次写入(含不同插件)后写覆盖,请用插件专属或厂商前缀的名字。
// 与 usage 已有字段同名(input_tokens、OpenAI 的 prompt_tokens_details 等)的 namespace 被忽略。
event.addExtension('my_namespace', { /* ... */ });

// 覆写一个 Anthropic 标准 usage 字段,改标准字段只能走这里。
// 若两个插件覆写同一字段,host 打 warn 日志(带双方的 reason)。
event.overrideStandardField('input_tokens', 1234, 'reason for override');
```

`StandardUsageField` 为 `'input_tokens' | 'output_tokens' | 'cache_creation_input_tokens' | 'cache_read_input_tokens'`。

没有插件覆写时,core 用自己的缓存记账填这几个字段(`packages/core/src/kiro/prompt-cache.ts`):`input_tokens` = 0,prompt 全部分进 `cache_read_input_tokens` / `cache_creation_input_tokens`。覆写在 wire 上优先;admin 请求日志只记 core 自己的数,不读覆写。

### 来源感知

`event.source` 标识网关路径,当前恒为:

- `'http-direct'` —— HTTP 直发路径(Claude 与 OpenAI 两个协议的端点都是)

OpenAI 端点并入 `addExtension` 的扩展;`overrideStandardField` 只取 `cache_read_input_tokens`,夹到 `[0, 输入总量]` 后映射成 `cached_tokens`(Chat `prompt_tokens_details`、Responses `input_tokens_details`),其余覆写不套(`prompt_tokens` 语义是输入总量,缓存是它的子集);`/api/*` 去泄漏镜像照常触发 hook,扩展字段不上 wire,`cached_tokens` 是标准字段、照常保留。

`event.inputTokensSource` 报告输入 token 的可靠性:

- `'client-estimate'` —— 对 wire 请求体做的本地分词估算
- `'upstream-reported'` —— 来自上游的权威计数

## 契约的版本管理

`@kiro2claude/plugin-api` 遵循 semver(破坏性改动 = major,策略见 `packages/plugin-api/src/types.ts` 头注释)。插件声明 `apiVersion: '1.x'` 以接入整条 1.x 线。host 注册前用 `assertApiVersion` 校验,只接受字面量 `'1.x'`,其它取值跳过该插件。

1.x 线内只加可选成员,用 `@since` 标注。1.1 加了 `HookRegistrar.onRequestAudit`;同一个插件要兼容 1.0 的 host,调用前先判断它在不在,判断不到就打一行 warn(见上面的例子),不要静默跳过。

当 2.0 落地(破坏性变更)时,适配后把插件的 `apiVersion` 改为 `'2.x'`。

## 示例

- [`packages/examples/echo-plugin/`](../packages/examples/echo-plugin) —— 最小契约示范
- [`packages/plugin-metering/`](../packages/plugin-metering/)、[`packages/plugin-derived/`](../packages/plugin-derived/) —— 内置插件,同样只经契约接入
- [`packages/plugin-security-audit/`](../packages/plugin-security-audit/) —— 用 `onRequestAudit` 在请求发上游前审内容（本地关键词/凭据扫描 + 审核接口），支持 observe / pre_block

## 许可证

`@kiro2claude/plugin-api` 本身是 MIT,所以你的插件(即便闭源)可自由依赖它。
