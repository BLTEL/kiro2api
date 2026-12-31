# kiro2api

kiro2api 是由 [BLTEL](https://github.com/BLTEL) 维护的 Kiro 多账号 API 网关。一次部署即可接入 Claude Messages、OpenAI Chat Completions 和 Responses API，在网页后台管理账号、查看额度和排查请求失败原因。

- **账号管理** 支持网页登录、批量导入和导出。导入时自动查找缺失的账号配置，额度验证成功后保存。
- **请求分配** 优先让同一会话使用同一账号，根据模型权限、剩余额度和账号状态分配新请求。
- **用量统计** 分开显示月度额度和额外积分，支持按账号、模型和时间筛选请求日志。
- **Docker 部署** 支持 Linux AMD64 和 ARM64。

> 本项目由社区独立维护，与 AWS、Amazon、Anthropic 和 Kiro 无官方关联。请遵守相关服务条款，妥善保管凭据。

## 快速开始（Docker）

```bash
git clone https://github.com/BLTEL/kiro2api.git
cd kiro2api
./scripts/docker-build.sh -t kiro2api        # 自动识别 x86 / arm64

mkdir -p data && sudo chown 1001:1001 data   # 容器里以 uid 1001 运行
docker run -d --name kiro2api --restart unless-stopped \
  -e KIRO2CLAUDE_HOST=0.0.0.0 \
  -e KIRO2CLAUDE_API_KEY=换成你的API密钥 \
  -e KIRO2CLAUDE_ADMIN_KEY=换成你的后台密码 \
  -e KIRO2CLAUDE_ACCOUNTS_FILE=/data/accounts.json \
  -v "$PWD/data:/data" \
  -p 127.0.0.1:8080:8080 \
  kiro2api
```

在本机打开 [管理后台](http://127.0.0.1:8080/admin)，输入后台密码。上面的命令只监听本机地址。部署到服务器时，可以通过 SSH 端口转发访问后台。

两个密钥的区别：

- `KIRO2CLAUDE_API_KEY`：客户端（Claude Code、New API 等）调用接口时用的密钥。
- `KIRO2CLAUDE_ADMIN_KEY`：登录网页后台用的密码。设置了它才会开启号池和后台。

## 添加账号

在后台的「添加账号」里选一种：

1. **Builder ID 登录**：点「开始登录」，页面给出一个验证码和链接。用任何一台电脑的浏览器打开链接、登录并确认，账号就自动加进来了。帮朋友加账号时，把链接和验证码发给他就行。
2. **IAM Identity Center 登录**：学校或公司的账号，填管理员给的 Start URL 和 Region，其余同上。
3. **粘贴或上传凭据**：粘贴或上传（可以一次选多个文件）kiro.rs 的 `credentials.json`、kiro-cli / Kiro IDE 的 token 文件加注册文件，或者另一台 kiro2api 导出的账号文件。

GitHub、Google 登录的账号也从第 3 种加：凭据里带上 `"authMethod": "social"`（或者 `provider` 是 `google` / `github`）就行，这类账号不需要 clientId / clientSecret。后台没有社交登录的「开始登录」流程，只能粘贴现成的凭据；它的刷新走 Kiro 自己的服务，没有抓包验证过，上游若改了格式会刷新失败。

已导入的账号缺少 `profileArn` 时，启动服务或点击「查额度」会自动尝试补全。使用组织账号时请保留 Start URL。若显示「额度查询失败」，先检查账号配置和网络，再点「查额度」重试，无需反复导入。

备注名可以不填，不填时账号列表和请求日志里都显示账号的邮箱。

账号列表每一行的「⋯」里有「导出 JSON」，右上角有「导出全部」（包括已停用的账号）。导出的文件在另一台 kiro2api 的「粘贴或上传凭据」里上传就能导入，名字和 IdC 的 Start URL 会一起带过去。文件里有凭据明文，注意保管。

注意：同一份凭据只能放在一个服务里用。两个服务同时刷新同一个 token 时，其中一个会失效。

## 怎么接入

后台最上面的「接入信息」里可以直接复制地址和密钥。

- **Claude 格式**：`http://127.0.0.1:8080/claude`
- **OpenAI 格式**：`http://127.0.0.1:8080/openai/v1`

Claude Code 示例：

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8080/claude
export ANTHROPIC_AUTH_TOKEN=你的API密钥
claude
```

New API：新建一个「Anthropic Claude」类型的渠道，填上面的 Claude 格式地址和 API 密钥。

## 号池怎么分配请求

- **同一个会话固定用同一个账号。** Kiro 的缓存按账号分开，换账号会让缓存失效、多花额度。
- **新会话轮流分给最久没用过的账号。**
- **只分给能用这个模型的账号。** 不同订阅能用的模型不一样（比如免费账号没有 Opus 5.5、GPT-5.6）。号池启动时、点「查额度」时、之后每 6 小时，都会向 Kiro 查一次每个账号能用哪些模型，账号列表里能看到「N 个模型」，鼠标放上去显示完整列表。没有任何启用的账号能用某个模型时，请求直接返回 404，不会发到上游。
- **出错时自动换账号。** 被限流（429）就冷却一会儿；额度用完就冷却到额度重置那天；凭据被拒就冷却 10 分钟。这三种情况都会把当前请求换到下一个账号重发。
- **refresh token 失效**的账号会自动停用，提示你重新登录。

## 请求日志

后台的「请求日志」标签记录每一次模型请求：时间、用的哪个账号、模型、思考强度、状态码和错误原因、总耗时和首字耗时、输入 / 缓存读 / 缓存写 / 输出 token、credits、客户端 IP 和 User-Agent。上面有按时间段的汇总，可以按账号、模型、成功或失败筛选。

- 只记这些元数据，**不记请求和回复的正文**。
- 缓存读和缓存写是根据 credits 反推的估算值，Kiro 上游不直接报告缓存。
- 存在 accounts 文件同目录的 `requests.db`（SQLite），默认保留 30 天。

## 多个客户端 Key

号池模式（设置了 `KIRO2CLAUDE_ADMIN_KEY`）下，除了 `KIRO2CLAUDE_API_KEY`，还可以给不同的人或程序各发一个 Key：

- 每个 Key 单独统计用量：Kiro credits，以及成功、失败两栏的调用次数和 token。上游已经扣费的失败请求和中途断开的请求也计入 credits。
- 可以给 Key 设积分上限，单位是 Kiro credits。已用达到上限后，这个 Key 的对话请求回 402 `billing_error`，`/models` 和 `count_tokens` 不受影响。用量一直累加，手动重置才清零。
- 上限是软上限：达到上限那一刻已经在处理的请求照常完成并计入，并发时会略微超出。
- 停用的 Key 和不认识的 Key 一样回 401。
- 用这些 Key 的请求，回复的 usage 里不带插件的扩展字段（如 `kiro_metering`），`/kiro/usage` 也只认 `KIRO2CLAUDE_API_KEY`，因为这些数据是整个号池的。
- 两个 Key 用同一个会话 ID，到上游也是两个会话。
- Key 存在 accounts 文件同目录的 `client-keys.json`（用 `KIRO2CLAUDE_CLIENT_KEYS_FILE` 改位置），只存 SHA-256 摘要，不存明文，权限 600。请求日志里记下每个请求用的是哪个 Key。
- `KIRO2CLAUDE_API_KEY` 不在这个文件里，照旧可用，没有上限。没有这个文件时，行为和以前一样。

## 下游模拟缓存

默认关闭（`KIRO2CLAUDE_CACHE_SIM_MODE=off`）。打开后，网关在回给下游的 usage 里报出缓存读写 —— 给接计费中转的客户端用。两种模式：

| | `prefix` | `fixed_ratio` |
|---|---|---|
| 依据 | 客户端请求里的 `cache_control` 断点 | 只看 prompt 总量，不看请求内容 |
| 账本 | 有：按客户端 Key 分域、会过期、命中续期 | 无，不读不写账本文件 |
| 首轮 | 只写不读（和 Anthropic 一样） | 就报命中，每轮同一比例 |
| `input_tokens` | 本轮新输入，至少 1 | 恒为 2（总量不足 2 时取总量） |
| 缓存写的 TTL | 按断点声明分 5m / 1h | 全归 5m，1h 恒为 0 |
| 和上游真实缓存的关系 | 客户端声明什么就算什么 | **没有关系，是按比例合成的** |

两种模式共同的部分：

- 只作用于 Claude Messages 两个端点（`/claude/v1/messages`、`/api/claude/v1/messages`）。OpenAI 端点和 GPT 模型不接：OpenAI 请求没有 `cache_control`。
- 总量仍是网关自己记的 prompt，模拟只决定三个字段之间的比例，所以 `input + cache_creation + cache_read` 和不开模拟时一样。
- 开着时 usage 里多一个 Anthropic 形状的 `cache_creation`，分 `ephemeral_5m_input_tokens` 和 `ephemeral_1h_input_tokens` 两档。
- 插件覆写仍然优先于模拟值。
- **和网关自己对上游真实缓存的精确记账是两套东西，互不读写。** 精确数照旧进请求日志、照旧用来算成本；请求日志新增的 `billed_input` / `billed_cache_write` / `billed_cache_read` / `billed_output` 四列记 wire 上实际发出的值（模式为 off 时也记），两者相减就是毛利。`cache_sim` 列记这一行用的是哪种模式。
- 回滚：设回 `off` 重启，wire 上的字节和没有这个功能时完全一样。

`prefix` 独有：

- 条目有效期 = max(客户端声明的 TTL, `KIRO2CLAUDE_CACHE_SIM_TTL_FLOOR_S`)，命中时续期。默认下限 3600 秒，所以客户端声明 5 分钟的条目也按 1 小时算。
- 只有完整成功的请求才写进账本：失败、断连、空流都不写。
- 账本存在 accounts 文件同目录的 `cache-sim.json`，只存哈希、token 数和过期时间，不存请求内容，权限 600。
- 下游报命中、上游其实已经冷掉的偏差是已知的：上游缓存只活约 5 分钟。

`fixed_ratio` 独有：

- `input_tokens` 恒为 2，其余按 `KIRO2CLAUDE_CACHE_SIM_READ_RATIO`（默认 0.8）分成缓存读和缓存写，读向下取整、余数归写。
- **报的数和上游真实缓存无关**，是按比例合成出来的。不要拿它判断缓存命中率，也不要拿它算成本 —— 毛利只能看请求日志里的精确数对 credits。

## 内容审核（security-audit 插件）

内置插件 `security-audit` 默认关闭。打开（`KIRO2CLAUDE_SECURITY_AUDIT_ENABLED=true`）后，在请求发上游之前检查本轮用户文字（默认只审 `claude-opus-5.5` / `claude-sonnet-5.5`，`MODELS` 可改）：

- **本地关键词**：名单文件放在仓库外，用 `KEYWORDS_FILE` 指定；JSON（分类名 → 字符串数组）或每行一条纯文本（`#` 开头为注释）。空示例见 [docs/security-audit-keywords.example.txt](docs/security-audit-keywords.example.txt)。仓库不提供真实名单。
- **凭据扫描**：按值、绑定和邻近佐证判断“出现了凭据值”，而不是“提到了字段名”；`CREDENTIAL_SCAN_MIN_INDICATORS`（2–4，默认 2）控制严格度。
- **审核接口**：OpenAI 兼容的 `POST {API_BASE_URL}/v1/moderations`（默认 `https://api.openai.com`，模型 `omni-moderation-latest`）。把去掉 `<system-reminder>` 开头文本块的本轮文字截到 `MAX_TEXT_CHARS`（默认 12000）后送审；关键词和凭据扫描查全文、不截断。审核请求不走号池出口，只直连或用 `API_PROXY_URL` 单独配置的代理，不读 HTTP(S)_PROXY。

命中后：`MODE=observe`（默认）只记录、放行，审核接口在后台查（队列 1000 条、4 个 worker）；`MODE=pre_block` 同步等待审核，命中回 400（`REJECT_STATUS` / `REJECT_MESSAGE` 可改，文案应中性）。审核接口失败默认放行（`FAIL_MODE=open`），可改成 `closed` 拒绝。审核接口判出的命中会记入 hash 黑名单并缓存，之后同样的文字不再调审核接口。日志和持久化只记结论、类别和文字哈希前 12 位，不存原文。

`KEYWORD_MODE` 默认 `keyword_and_api`；`keyword_only` 只跑本地关键词/凭据、不调审核接口；`api_only` 跳过全部本地规则（包括凭据扫描）、只调审核接口。`API_TIMEOUT_MS` 要小于 host 的 10 秒审核超时；配到 10 秒及以上时 host 会先按放行处理，`FAIL_MODE=closed` 也不会拒绝。

开启审核接口意味着本轮用户文字会发给配置的第三方服务；启用前确认提供方和数据使用要求。全部配置与默认值见 `.env.example` 的 security-audit 一节。

回滚：设 `KIRO2CLAUDE_SECURITY_AUDIT_ENABLED=false` 重启；`DB_FILE` 是单独的 SQLite 文件，可以直接删除。

## 思考（thinking）怎么控制

思考在 Kiro 里是请求参数，不是单独的模型，所以模型列表里没有 `-thinking` 版本。规则很简单：

- **客户端没说**：能思考的模型就开着思考，强度用模型自己的默认档位。
- **客户端说了**：以客户端为准。比如 Claude Code 里调的思考强度会照样生效；Cherry Studio 这类客户端发的旧式思考预算（`budget_tokens`）会换算成对应的强度档位。
- **关不掉思考的模型**（Opus 5.5、Sonnet 5.5）：客户端要求关闭时，按最低强度 low 思考。
- 任何模型名后面加 `-thinking` 都能用（比如 `claude-sonnet-5-5-thinking`、`glm-5-thinking`），等同于不带后缀的名字，方便沿用老配置。

## 支持的模型

和 Kiro 上游（kiro-cli 身份）实际提供的模型一一对应。「思考」一栏中，「常开」表示关不掉，「可开可关」表示可以关闭，「无」表示网关不做思考控制、直接转发。

| 模型 | 上下文 | 思考 |
|---|---|---|
| `claude-opus-5-5` `claude-sonnet-5-5` | 1M | 常开 |
| `claude-haiku-5-5` `claude-opus-5` `claude-sonnet-5` `claude-opus-4-8` `claude-opus-4-7` `claude-opus-4-6` `claude-sonnet-4-6` | 1M | 可开可关 |
| `gpt-5.6-sol` `gpt-5.6-terra` `gpt-5.6-luna` | 922K | GPT 推理 |
| `auto` `kimi-k3` | 1M | 无 |
| `claude-opus-4-5` `claude-sonnet-4-5` `claude-haiku-4-5` `glm-5` | 200K | 无 |
| `qwen3-coder-next` | 256K | 无 |
| `minimax-m2.5` `minimax-m2.1` | 196K | 无 |
| `deepseek-3.2` | 164K | 无 |

## 常用环境变量

| 变量 | 作用 |
|---|---|
| `KIRO2CLAUDE_API_KEY` | 客户端调用接口用的密钥（必填） |
| `KIRO2CLAUDE_ADMIN_KEY` | 后台密码，设置后开启号池和 `/admin` 后台 |
| `KIRO2CLAUDE_ACCOUNTS_FILE` | 账号文件路径，默认是工作目录下的 `accounts.json` |
| `KIRO2CLAUDE_REQUEST_LOG_DAYS` | 请求日志保留天数，默认 30，设为 0 关闭 |
| `KIRO2CLAUDE_REQUEST_LOG_FILE` | 请求日志文件，默认是 accounts 文件同目录的 `requests.db` |
| `KIRO2CLAUDE_CLIENT_KEYS_FILE` | 客户端 Key 文件，默认是 accounts 文件同目录的 `client-keys.json`，见「多个客户端 Key」 |
| `KIRO2CLAUDE_CACHE_SIM_MODE` | 下游模拟缓存，`off`（默认）/ `prefix` / `fixed_ratio`，见「下游模拟缓存」 |
| `KIRO2CLAUDE_CACHE_SIM_READ_RATIO` | `fixed_ratio` 下算作缓存读的比例，默认 0.8，范围 0–1 |
| `KIRO2CLAUDE_CACHE_SIM_TTL_FLOOR_S` | `prefix` 下条目有效期下限（秒），默认 3600，范围 0–3600，0 = 按客户端声明 |
| `KIRO2CLAUDE_CACHE_SIM_FILE` | `prefix` 的账本文件，默认是 accounts 文件同目录的 `cache-sim.json` |
| `KIRO2CLAUDE_CACHE_SIM_MAX_ENTRIES` | `prefix` 的账本条目上限，默认 100000，超出按最后命中时间淘汰 |
| `KIRO2CLAUDE_HOST` / `KIRO2CLAUDE_PORT` | 监听地址和端口，默认 `127.0.0.1:8080`，容器里要设成 `0.0.0.0` |
| `KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB` | 请求体上限（MB），默认 50，范围 1–200，超出回 413 |

完整配置见 [.env.example](.env.example)。

`accounts.json` 里有账号凭据的明文，权限默认是 600，不要提交到代码仓库，也不要发给别人。

## 本地开发

```bash
pnpm install
pnpm build
pnpm --filter @kiro2claude/core test
```

## 协议

本项目采用 [MIT 许可证](LICENSE)。

本地 Claude 分词器的许可与版权声明见 [分词器许可证](packages/core/src/tokenizer/claude/LICENSE)。
