# plugin-security-audit

> **内置 runtime 插件**（作为 `@kiro2claude/core` 的依赖随镜像携带，**默认关闭**）：通过 [`@kiro2claude/plugin-api`](../plugin-api/) 的 `onRequestAudit`（plugin-api 1.1）在请求发上游之前审本轮用户文字。日志与持久化只记结论、类别和文字 SHA-256 哈希前 12 位，不存原文。

## 解决什么问题

降低账号因违规内容被封的风险。在每个模型请求发上游前，按固定顺序判定：

1. **模型范围**：默认只审上游 id `claude-opus-5.5`、`claude-sonnet-5.5`（`MODELS` 可配）。
2. **本地关键词**：`KEYWORDS_FILE` 指向的名单；JSON（分类名 → 字符串数组）或每行一条纯文本。匹配不分大小写、折叠空白，查全文不截断。仓库只放空示例（[`docs/security-audit-keywords.example.txt`](../../docs/security-audit-keywords.example.txt)），不放真实名单。
3. **凭据扫描**：按值、绑定、邻近佐证三层判定“出现了凭据值”，而不是“提到了字段名”；`CREDENTIAL_SCAN_MIN_INDICATORS`（2–4）控制严格度。
4. **hash 黑名单**：只记审核接口判出的命中，请求路径只读内存，每 5 秒批量写 SQLite，关停时再写一次。
5. **结论缓存**：内存 Map，按插入顺序淘汰；阈值、接口地址或模型变化会清空。
6. **审核接口**：`POST {API_BASE_URL}/v1/moderations`（OpenAI 形状）。送审文字去掉 `<system-reminder>` 开头的 text 块后截到 `MAX_TEXT_CHARS` 个码点。请求不走号池出口，只直连或用 `API_PROXY_URL` 单独配置的代理，不读 HTTP(S)_PROXY；响应体不记日志。

`KEYWORD_MODE` 默认 `keyword_and_api`；`keyword_only` 只跑本地关键词/凭据、不调审核接口；`api_only` 跳过全部本地规则（包括凭据扫描）、只调审核接口。`API_TIMEOUT_MS` 应小于 host 的 10 秒请求前审核超时；`>=10000` 时 host 会先按放行处理，`FAIL_MODE=closed` 也不生效。

命中后：`MODE=observe`（默认）只记录、放行，审核接口在后台队列里查（等待 1000 条、4 个 worker，满了记 `skip:queue_full`）；`MODE=pre_block` 同步等待审核并回 `REJECT_STATUS` / `REJECT_MESSAGE`（默认 400 + 中性文案）。审核接口失败默认放行（`FAIL_MODE=open`），可改成 `closed` 拒绝；`observe` 永远放行。`pre_block` 的审核调用最多 `API_MAX_INFLIGHT` 个在飞，满了记 `inflight_full`、不排队。

## 关键真相源

| 想看 | 文件 |
|---|---|
| KiroPlugin manifest + hook 注册 | `src/index.ts` |
| 判定顺序 / observe / pre_block / 失败处理 | `src/audit.ts` |
| 配置解析与范围校验 | `src/config.ts` |
| 关键词解析与 Aho-Corasick | `src/keywords.ts` |
| 凭据扫描 | `src/credential-scan.ts` |
| 审核接口客户端与阈值判定 | `src/moderation.ts` |
| 结论缓存 / hash 黑名单 / 后台队列 | `src/verdict-cache.ts` / `src/blacklist.ts` / `src/observe-queue.ts` |

## 环境变量

前缀 `KIRO2CLAUDE_SECURITY_AUDIT_`。全部变量与默认值见 [`.env.example`](../../.env.example) 的 security-audit 一节。

| 变量 | 默认 | 作用 |
|---|---|---|
| `ENABLED` | `false` | 总开关；关闭时不注册 hook |
| `MODE` | `observe` | `observe` 只记录放行，`pre_block` 命中即拒 |
| `MODELS` | `claude-opus-5.5,claude-sonnet-5.5` | 要审的上游模型 id |
| `KEYWORD_MODE` | `keyword_and_api` | `keyword_and_api` / `keyword_only` / `api_only` |
| `KEYWORDS_FILE` | 空 | 仓库外的关键词名单；空 = 不查关键词 |
| `CREDENTIAL_SCAN` | `false` | 是否扫凭据值 |
| `CREDENTIAL_SCAN_MIN_INDICATORS` | `2` | 严格度，范围 2–4 |
| `REJECT_STATUS` | `400` | 拒绝时回的状态码 |
| `REJECT_MESSAGE` | `This request cannot be processed.` | 拒绝文案（应中性） |
| `MAX_TEXT_CHARS` | `12000` | 送审文字上限（码点） |
| `API_KEY` | 空 | 审核接口 Key；空时记 `error:no_key` |
| `API_BASE_URL` | `https://api.openai.com` | 审核接口 origin，不带 `/v1` |
| `API_MODEL` | `omni-moderation-latest` | 审核模型 |
| `API_TIMEOUT_MS` | `3000` | 审核请求超时，100–30000 |
| `API_MAX_INFLIGHT` | `32` | `pre_block` 同时在飞上限 |
| `API_PROXY_URL` | 空 | 审核请求单独使用的代理（http/https/socks），空 = 直连 |
| `THRESHOLDS` | 13 类各 `0.5` | 各类阈值 JSON；0 = 不判这一类 |
| `FAIL_MODE` | `open` | 审核接口失败时放行（`open`）或拒绝（`closed`） |
| `HASH_BLACKLIST` | `true` | 审核接口命中是否记入 hash 黑名单 |
| `DB_FILE` | 空 | 黑名单 SQLite 文件；空 = 只存内存 |
| `VERDICT_CACHE_SECS` | `3600` | 结论缓存秒数 |

## 测试

```bash
pnpm --filter @kiro2claude/plugin-security-audit test
```
