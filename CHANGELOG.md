# [1.18.0](https://github.com/BLTEL/kiro2api/compare/v1.17.1...v1.18.0) (2026-12-31)


### Bug Fixes

* **pool:** 社交账号刷新不带有效期也能用，401 首次成功后才判失效 ([#17](https://github.com/BLTEL/kiro2api/issues/17)) ([22f6df5](https://github.com/BLTEL/kiro2api/commit/22f6df5cff6cf34834fff7d2c36fa54ee970dd06)), closes [#20](https://github.com/BLTEL/kiro2api/issues/20)


### Features

* **pool:** 号池能加 GitHub / Google 社交登录账号 ([#17](https://github.com/BLTEL/kiro2api/issues/17)) ([ba66ce4](https://github.com/BLTEL/kiro2api/commit/ba66ce4a61797eea07143269a5d2422d4cbbba1c))

## [1.17.1](https://github.com/BLTEL/kiro2api/compare/v1.17.0...v1.17.1) (2026-12-31)


### Bug Fixes

* **kiro:** 升 kiro-cli fixture 到 3.14.0 并对齐新 wire ([e72a334](https://github.com/BLTEL/kiro2api/commit/e72a3347377578ed387c2a01561c49827880d6c1))

# [1.17.0](https://github.com/BLTEL/kiro2api/compare/v1.16.0...v1.17.0) (2026-12-31)


### Bug Fixes

* **security-audit:** 超时和状态码配置不再静默失效，凭据扫描不再误判数字 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([112264a](https://github.com/BLTEL/kiro2api/commit/112264a71c7bd94718ea56ae6a927e8ac0e161a0))


### Features

* **security-audit:** 插件随 core 进镜像并补齐配置和文档 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([f673cdd](https://github.com/BLTEL/kiro2api/commit/f673cddbc0cb4274d50b6331502aceca3cb8ef36))
* **security-audit:** 请求发上游前能按关键词和凭据扫描记录或拦截 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([6a25f84](https://github.com/BLTEL/kiro2api/commit/6a25f840e47af795c4d3d900d0c91c55d31ce1c8))
* **security-audit:** 请求可交给审核接口判定并缓存、记入黑名单 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([ca2486e](https://github.com/BLTEL/kiro2api/commit/ca2486e204801ddd18bed32da4f44ad39a54dd48))

# [1.16.0](https://github.com/BLTEL/kiro2api/compare/v1.15.0...v1.16.0) (2026-12-31)


### Bug Fixes

* **pool:** 管理页「添加账号」的标签页在窄屏下换行而不是挤出横向滚动 ([#6](https://github.com/BLTEL/kiro2api/issues/6)) ([34c155b](https://github.com/BLTEL/kiro2api/commit/34c155ba2d4d6d3091b48c13d0e51b4b494b472d))


### Features

* **pool:** 号池能加 Kiro API Key 账号，不刷新也不泄露 key ([#6](https://github.com/BLTEL/kiro2api/issues/6)) ([75bd2d7](https://github.com/BLTEL/kiro2api/commit/75bd2d72f56b15b0cdd943e468cc2aa8e199fd7d))
* **pool:** 已有账号能原地重新登录或换凭据，名字、出口和统计都保留 ([#6](https://github.com/BLTEL/kiro2api/issues/6)) ([972375b](https://github.com/BLTEL/kiro2api/commit/972375b52a7cc072b92f7afd65522c7c8dbf930b))

# [1.15.0](https://github.com/BLTEL/kiro2api/compare/v1.14.1...v1.15.0) (2026-12-31)


### Bug Fixes

* **claude:** system 以计费头开头时，模拟缓存只去掉计费头那一行 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([ce09c1d](https://github.com/BLTEL/kiro2api/commit/ce09c1d316ee769191dec24f7467e4d228a792e0))
* **claude:** tool_result 内层 block 的 cache_control 计入断点上限并算作断点 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([8af45dd](https://github.com/BLTEL/kiro2api/commit/8af45dd8398a4e9f898a2a2b1f2bf10897500a14))
* **claude:** 只有计费头的 system 块上的 cache_control 照常校验并占名额 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([0208e49](https://github.com/BLTEL/kiro2api/commit/0208e49691a0bc76a89ffc2bec4bef44a718423b))
* **claude:** 固定比例模式不再把 Claude 路由上的 GPT 请求也算成缓存命中 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([bd4397b](https://github.com/BLTEL/kiro2api/commit/bd4397b82065812b6c674081d60878a850f9f240))
* **claude:** 嵌套过深的请求体不再让模拟缓存抛错，改为不模拟 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([f41d9d9](https://github.com/BLTEL/kiro2api/commit/f41d9d9c8acd0534dd75d6b06cb81e9b1f1ab015))
* **claude:** 末尾消息只有空内容时，模拟缓存仍把本轮输入记为 input ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([22312ca](https://github.com/BLTEL/kiro2api/commit/22312caca1e038c42565dca481053f0de10b467b))
* **claude:** 末尾消息没有 block 时，模拟缓存仍把本轮输入记为 input ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([4d4392a](https://github.com/BLTEL/kiro2api/commit/4d4392ae4ec62df801d1aae38486498722183aee))


### Features

* **claude:** 打开模拟缓存后，下游看到按自己 cache_control 算出的缓存读写 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([a365d3c](https://github.com/BLTEL/kiro2api/commit/a365d3c0a674fd4056f0c95c8a7b38d473d68394))
* **claude:** 模拟缓存多一个固定比例模式，不看客户端断点直接按比例报缓存 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([e426028](https://github.com/BLTEL/kiro2api/commit/e426028c63155090d7e035c57c7566edfb195a58))
* **claude:** 模拟缓存往回查时连续的 tool_use、tool_result 各只算一个位置 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([68507ec](https://github.com/BLTEL/kiro2api/commit/68507ec73ef804facfcfe6d1f6bb9e4ece48a54f))
* **claude:** 模拟缓存有了账本，能记住哪些前缀缓存过、按客户端 Key 分开 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([a71b251](https://github.com/BLTEL/kiro2api/commit/a71b2515e948a51a3c39da1bb148da0e271725a5))
* **claude:** 能从原始请求体算出模拟缓存的断点和前缀哈希链 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([4a0754a](https://github.com/BLTEL/kiro2api/commit/4a0754ae6a732e57855ab00f61cc7803901786a5))

## [1.14.1](https://github.com/BLTEL/kiro2api/compare/v1.14.0...v1.14.1) (2026-12-31)


### Bug Fixes

* **ci:** 发版镜像名把 owner 转成小写，不再因大写仓库名构建失败 ([aae28d5](https://github.com/BLTEL/kiro2api/commit/aae28d544cffb2dd4d388884d602331f8d1bcbeb))

# [1.14.0](https://github.com/BLTEL/kiro2api/compare/v1.13.0...v1.14.0) (2026-12-31)


### Bug Fixes

* **core:** 审计拒绝文案按 code point 截断,不再切出半个代理对 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([0eb6b76](https://github.com/BLTEL/kiro2api/commit/0eb6b768fb4254f1af4023d5a8c13a8071081647))
* **core:** 审计插件 10 秒不回复时请求照常放行,不再一直挂着 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([6844664](https://github.com/BLTEL/kiro2api/commit/68446649b79e288758d5e7b37beaa42a8e279e24))
* **core:** 审计插件回的 401 / 403 改成 400,不再被当成 Key 失效 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([8cbede7](https://github.com/BLTEL/kiro2api/commit/8cbede7c28256f825c2060a89ff484e15852df2a))
* **core:** 审计插件给的拒绝文案截到 500 字再发给客户端 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([84ceebd](https://github.com/BLTEL/kiro2api/commit/84ceebdabc6cac77886e92b8da6d2505ab3ffe20))
* **core:** 审计看到本轮发给上游的全部用户文字,末尾多条 user 消息不再绕过 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([f7870e2](https://github.com/BLTEL/kiro2api/commit/f7870e20bc2bf907f60bf87e8e7235a9c5a7f857))
* **core:** 客户端 Key 文件里的记录字段不合法时拒绝启动 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([6c1c1cb](https://github.com/BLTEL/kiro2api/commit/6c1c1cb757946e006cd16f6a4b1149d9c94f78d5))
* **core:** 带上游状态码的内部异常不再被当成客户端错误 ([#1](https://github.com/BLTEL/kiro2api/issues/1)) ([f6b3f12](https://github.com/BLTEL/kiro2api/commit/f6b3f12997b797b77c8d8fbf97744c5ae7c08c4f))
* **core:** 序列化失败的响应不再带出内部异常文本 ([#1](https://github.com/BLTEL/kiro2api/issues/1)) ([a0457b6](https://github.com/BLTEL/kiro2api/commit/a0457b662e04a062d8cfdf04cef0afa844c3a8ca))
* **core:** 没分类的路由异常回 500 ([#1](https://github.com/BLTEL/kiro2api/issues/1)) ([1ad2bd5](https://github.com/BLTEL/kiro2api/commit/1ad2bd579a59f62fe6de4c473806f27c6b6b8e63))
* **core:** 没带 Key 的请求在读请求体之前就回 401 ([#1](https://github.com/BLTEL/kiro2api/issues/1)) ([8c2e3d3](https://github.com/BLTEL/kiro2api/commit/8c2e3d392eb521245f45981b9b1f463ca4cf1d58))
* **core:** 请求体上限可用 KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB 配置 ([#1](https://github.com/BLTEL/kiro2api/issues/1)) ([7b54d29](https://github.com/BLTEL/kiro2api/commit/7b54d2968db2a29d052745325becd84cdeb522da))
* **core:** 请求收完后客户端断开再出的故障按真实故障记录 ([#1](https://github.com/BLTEL/kiro2api/issues/1)) ([90f7026](https://github.com/BLTEL/kiro2api/commit/90f7026ccd3a0d4dab59ce08457906ca66df7b0c))
* **core:** 读请求体之前出的故障不再被当成客户端断开 ([#1](https://github.com/BLTEL/kiro2api/issues/1)) ([d25ef18](https://github.com/BLTEL/kiro2api/commit/d25ef1848928f599cf0c09e52407b49fcc1efe29))
* **core:** 路由里没接住的错误按协议回中性错误体 ([#1](https://github.com/BLTEL/kiro2api/issues/1)) ([1d78c43](https://github.com/BLTEL/kiro2api/commit/1d78c43d90ab33f7a8a78a865b7315c472d7fa9f))
* **pool:** 上游已用低于基线时重新开始本期对账 ([#3](https://github.com/BLTEL/kiro2api/issues/3)) ([c464df4](https://github.com/BLTEL/kiro2api/commit/c464df4eb4239161201e526ea4419f541190283f))
* **pool:** 两次计入的超线至少隔 10 分钟，连着查额度不会凑满 3 次 ([#3](https://github.com/BLTEL/kiro2api/issues/3)) ([7ad43eb](https://github.com/BLTEL/kiro2api/commit/7ad43eb2480fb67b125f7e8790082a516ff2498b))
* **pool:** 同一份凭据导入两次时第二次报已存在，号池只留一个账号 ([#6](https://github.com/BLTEL/kiro2api/issues/6)) ([5aa4fc8](https://github.com/BLTEL/kiro2api/commit/5aa4fc8e618397ac937ad9532a1858ac1ae54eab))
* **pool:** 回滚后再升级不再把网关自己记的积分算成差额 ([#3](https://github.com/BLTEL/kiro2api/issues/3)) ([ebf3c44](https://github.com/BLTEL/kiro2api/commit/ebf3c4496230196ed38c9d4294d7f888c3d2c19b))
* **pool:** 导入不再把 AWS 的 tokenEndpoint 和 Identity Center 背后的 Okta / Entra 当成外部身份源 ([#6](https://github.com/BLTEL/kiro2api/issues/6)) ([e37db3b](https://github.com/BLTEL/kiro2api/commit/e37db3b55cab48047521e299430d117e46d22eba))
* **pool:** 导入查重也比 kiro-cli SQLite 里的当前 refresh token ([#6](https://github.com/BLTEL/kiro2api/issues/6)) ([c5bcff7](https://github.com/BLTEL/kiro2api/commit/c5bcff714ddb3773d3a77d614e6c5b18e93c94d7))
* **pool:** 导入遇到不认识的 authMethod 照常收下，由 clientId / clientSecret 决定 ([#6](https://github.com/BLTEL/kiro2api/issues/6)) ([a3e6ec9](https://github.com/BLTEL/kiro2api/commit/a3e6ec943059394667962d4920f499c94af4b339))
* **pool:** 按内容选号不再把会话绑到那个号上 ([#2](https://github.com/BLTEL/kiro2api/issues/2)) ([e8f9bed](https://github.com/BLTEL/kiro2api/commit/e8f9bed195c0a96db3d8aeb0327cd29b16ab1497))
* **pool:** 本期对账显示计费丢失笔数，提示差额可能偏大 ([#3](https://github.com/BLTEL/kiro2api/issues/3)) ([f7ce509](https://github.com/BLTEL/kiro2api/commit/f7ce5091d915b055b3bddf3d02c4d491b83038a3))
* **pool:** 管理页把重复导入单独计成已存在并列出账号名，设备码登录不再提示已添加 ([#6](https://github.com/BLTEL/kiro2api/issues/6)) ([414a3cf](https://github.com/BLTEL/kiro2api/commit/414a3cf79a2ab5c8fa61887ffb04998b5199685b))
* **pool:** 请求头会话键加 x-claude-code-agent-id 时映射成 subagent 会话 ([#2](https://github.com/BLTEL/kiro2api/issues/2)) ([7e22491](https://github.com/BLTEL/kiro2api/commit/7e22491ad1865c771c5b6373d64603738befcb9a))


### Features

* **core:** 不同客户端 Key 用同一个会话键时，上游也是两个会话 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([296e90c](https://github.com/BLTEL/kiro2api/commit/296e90c3526a214d41501bda3f1cc2b4ef131642))
* **core:** 号池模式下可以用多个客户端 Key，各自记用量、超限回 402 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([c08fe61](https://github.com/BLTEL/kiro2api/commit/c08fe61636dffa4e8fa772f2b18f9e2d668687c0))
* **core:** 插件可以在请求发上游之前审计并拒绝请求 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([77e46c3](https://github.com/BLTEL/kiro2api/commit/77e46c30f8b40e3a5f0abfd00f256bd1491b11d0))
* **core:** 新增客户端 Key 文件存储，只存摘要不存明文 ([#4](https://github.com/BLTEL/kiro2api/issues/4)) ([509ce52](https://github.com/BLTEL/kiro2api/commit/509ce52151024d76f30eec34ea58a669b6514553))
* **plugin-api:** 插件可以注册请求前审计钩子 ([#5](https://github.com/BLTEL/kiro2api/issues/5)) ([00cd276](https://github.com/BLTEL/kiro2api/commit/00cd276561b15266d187dda6b7e4506b710d35e5))
* **pool:** Claude 路由认 x-session-id 等请求头作为会话键 ([#2](https://github.com/BLTEL/kiro2api/issues/2)) ([6cc75fa](https://github.com/BLTEL/kiro2api/commit/6cc75fade702d0dfb4d01c072c113d9089e3d576))
* **pool:** 导入把 idc / builder-id / iam 视为同一类，外部身份源和未知 authMethod 给明确报错 ([#6](https://github.com/BLTEL/kiro2api/issues/6)) ([143d6ba](https://github.com/BLTEL/kiro2api/commit/143d6ba652d9b4b6606e59533fde19eebe5042a6))
* **pool:** 每个账号记本期积分并和上游已用对账 ([#3](https://github.com/BLTEL/kiro2api/issues/3)) ([7594347](https://github.com/BLTEL/kiro2api/commit/759434768dd767237ad94928ebfbcdc6a36e956f))
* **pool:** 没带会话标识的连续请求按缓存前缀留在同一个账号 ([#2](https://github.com/BLTEL/kiro2api/issues/2)) ([1c3b27e](https://github.com/BLTEL/kiro2api/commit/1c3b27e206ef3fe4fdcd24ba41b1d20b4d27d3bf))
* **pool:** 管理页显示对账差额、号池可用积分和约可用小时 ([#3](https://github.com/BLTEL/kiro2api/issues/3)) ([6123721](https://github.com/BLTEL/kiro2api/commit/61237219955df454b92113e5b4063de18d4e580f))

# [1.13.0](https://github.com/yupanzi/kiro2claude/compare/v1.12.0...v1.13.0) (2026-10-25)


### Features

* **core:** 移除 Claude 4.5 全系,老名字兜底到家族最新版本 ([8893d16](https://github.com/yupanzi/kiro2claude/commit/8893d16bd1c75b2b483079828c24876b739fe9c1))

# [1.12.0](https://github.com/yupanzi/kiro2claude/compare/v1.11.0...v1.12.0) (2026-10-25)


### Bug Fixes

* **core:** GPT context window 默认按上游现行分母 922000 换算 ([82992cc](https://github.com/yupanzi/kiro2claude/commit/82992ccc6a1a5c52c4a4e21341f151071770b166))
* **kiro:** 上游身份对齐 kiro-cli 交互会话,抓包改录交互式 TUI ([08cfe13](https://github.com/yupanzi/kiro2claude/commit/08cfe135b6578930472e7a4b849136601410e3c0))
* **kiro:** 升 kiro-cli fixture 到 2.34.0 ([a22475d](https://github.com/yupanzi/kiro2claude/commit/a22475d2e477c0c8955d9ecc36b7b3eff0c1250b))
* **plugin-derived:** GPT 超过 272K 按整单双倍反演缓存 ([8fe73d6](https://github.com/yupanzi/kiro2claude/commit/8fe73d663d19427fa5760845a8edcdfca7e72284))
* **plugin-derived:** gpt-5.6-luna 按上游现行倍率 0.6 反演缓存 ([8cff0e1](https://github.com/yupanzi/kiro2claude/commit/8cff0e14c2093c2423267e234075a0472152c31c))


### Features

* **core:** 支持 claude-haiku-5.5 ([60a6ce8](https://github.com/yupanzi/kiro2claude/commit/60a6ce87b85da8200dce62beb8b90457028f0d23))

# [1.11.0](https://github.com/yupanzi/kiro2claude/compare/v1.10.1...v1.11.0) (2026-10-07)


### Features

* **core:** 支持 claude-sonnet-5.5,升 kiro-cli fixture 到 2.28.0 ([b49034f](https://github.com/yupanzi/kiro2claude/commit/b49034f70309e189d1205399e522b7fac20291ef))

## [1.10.1](https://github.com/yupanzi/kiro2claude/compare/v1.10.0...v1.10.1) (2026-09-27)


### Bug Fixes

* 额度耗尽统一回 402,修正模型映射、opus-5.5 effort 与 derived 计价口径 ([90927a8](https://github.com/yupanzi/kiro2claude/commit/90927a8db011be07041fe2a728f3b1a1ab19858f))

# [1.10.0](https://github.com/yupanzi/kiro2claude/compare/v1.9.0...v1.10.0) (2026-09-27)


### Bug Fixes

* **core:** 模型映射按版本号精确匹配,不再把新版本静默换成旧模型 ([c083a1e](https://github.com/yupanzi/kiro2claude/commit/c083a1e80992174dc5ba9b290c88723f73066f77))
* **kiro:** 升 kiro-cli fixture 到 2.24.1 ([0dc9694](https://github.com/yupanzi/kiro2claude/commit/0dc96948f4423947eaafa34dd952f8712e400a4d))
* **openai:** 缓存命中经 cached_tokens 上报,不再恒为 0 ([4acc7f2](https://github.com/yupanzi/kiro2claude/commit/4acc7f21dcb478d96c34a89aa28784185d91e9aa))
* **plugin-derived:** sonnet-5 按 $2/$10 标准价计成本,反演改按 Kiro 倍率 ([56677fa](https://github.com/yupanzi/kiro2claude/commit/56677faa4c30f437a8d79ebd9b47bd972c820c06))


### Features

* **core:** 支持 claude-opus-5.5,移除 Fable 系列 ([8a4e1c6](https://github.com/yupanzi/kiro2claude/commit/8a4e1c61048b0e8ac7ce5c11f051a42a6a8a1b58))

# [1.9.0](https://github.com/yupanzi/kiro2claude/compare/v1.8.0...v1.9.0) (2026-09-23)


### Features

* **core:** 上游 wire 对齐 kiro-cli V3(KAS),subagent 按独立会话映射 ([864346e](https://github.com/yupanzi/kiro2claude/commit/864346e9f4b6ace09605b823fc7c1a7027c12ef3))
* **openai:** 会话 id 按客户端会话派生,Responses 推理经 encrypted_content 往返 ([3f406af](https://github.com/yupanzi/kiro2claude/commit/3f406af1f3dc0deba3cafad9110f586778e21a89))
* **plugin-derived:** GPT 缓存命中由 credits 反演 ([cf17c8d](https://github.com/yupanzi/kiro2claude/commit/cf17c8d68bd4dcb7fdd5a2fcd63d69c37a19c924))

# [1.8.0](https://github.com/yupanzi/kiro2claude/compare/v1.7.0...v1.8.0) (2026-09-23)


### Features

* **core:** 支持 claude-fable-5.1 ([432fbc6](https://github.com/yupanzi/kiro2claude/commit/432fbc69cce7d4d3b21eafee2607dd93f07cac00))

# [1.7.0](https://github.com/yupanzi/kiro2claude/compare/v1.6.4...v1.7.0) (2026-09-19)


### Features

* **core:** thinking / effort 改走上游原生字段,历史推理按签名回传 ([2144534](https://github.com/yupanzi/kiro2claude/commit/2144534cfbc315dff3c7c59133c37a65627830b0))

## [1.6.4](https://github.com/yupanzi/kiro2claude/compare/v1.6.3...v1.6.4) (2026-09-15)


### Bug Fixes

* **core:** GPT context window 按上游 1M 计,不再把 token 数低报 3.68 倍 ([3b6c0c1](https://github.com/yupanzi/kiro2claude/commit/3b6c0c1137e8f800d2a8b3a203912274fa97faeb))

## [1.6.3](https://github.com/yupanzi/kiro2claude/compare/v1.6.2...v1.6.3) (2026-09-11)


### Bug Fixes

* **core:** system 文本折进首条 user 消息,网关不再伪造 assistant 轮次 ([913d61c](https://github.com/yupanzi/kiro2claude/commit/913d61c7db1ab034c1a710af358eb0a2b5c5b84a))

## [1.6.2](https://github.com/yupanzi/kiro2claude/compare/v1.6.1...v1.6.2) (2026-09-09)


### Bug Fixes

* **core:** tool_result 里的多张图片按调用归属,不再只靠回执顺序 ([bb27dd5](https://github.com/yupanzi/kiro2claude/commit/bb27dd5d7a1b2c8de5edac24deac5f956e5f9ce7))

## [1.6.1](https://github.com/yupanzi/kiro2claude/compare/v1.6.0...v1.6.1) (2026-09-08)


### Bug Fixes

* **core:** 子 agent 发给父线程的中间消息不再丢正文 ([afe9767](https://github.com/yupanzi/kiro2claude/commit/afe9767e9e391514cf9a11df4d34372692e3700d))

# [1.6.0](https://github.com/yupanzi/kiro2claude/compare/v1.5.5...v1.6.0) (2026-09-08)


### Features

* **kiro:** 上游连接池大小可配,默认 50 提到 100 ([b3872f7](https://github.com/yupanzi/kiro2claude/commit/b3872f7663b5f4ad6690a373b2698cc686ac22ba))

## [1.5.5](https://github.com/yupanzi/kiro2claude/compare/v1.5.4...v1.5.5) (2026-09-08)


### Bug Fixes

* **core:** 链路上被静默丢弃的内容不再伪装成成功 ([c568a59](https://github.com/yupanzi/kiro2claude/commit/c568a5969f5611cb892b117aedabfacd9022b43b))

## [1.5.4](https://github.com/yupanzi/kiro2claude/compare/v1.5.3...v1.5.4) (2026-09-06)


### Bug Fixes

* **core:** 截断的 tool_use 改判 max_tokens,不再谎报完整调用 ([962e52f](https://github.com/yupanzi/kiro2claude/commit/962e52f9e24137a778338cc5b7441d9545d90e2d))
* **kiro:** assistant 历史补 messageId,按 toolUseId 确定性派生 ([80aa9f0](https://github.com/yupanzi/kiro2claude/commit/80aa9f0d44499dbcfb077843d9718a779d3700bd))
* **kiro:** 重试头改由 RetryExecutor 注入,升 kiro-cli 画像到 2.21.1 ([219ba8b](https://github.com/yupanzi/kiro2claude/commit/219ba8bd0b9a5525f2ceca3f2951ff81a66ac1db))

## [1.5.3](https://github.com/yupanzi/kiro2claude/compare/v1.5.2...v1.5.3) (2026-08-20)


### Bug Fixes

* **openai:** 展开 Codex 默认 namespace 工具,归一工具结果 output ([b0c5972](https://github.com/yupanzi/kiro2claude/commit/b0c5972be53d160f38000261cc01550d858f0468))

## [1.5.2](https://github.com/yupanzi/kiro2claude/compare/v1.5.1...v1.5.2) (2026-08-17)


### Bug Fixes

* **core:** thinking 标签解析改行首文法,修复思维链与正文串扰 ([1f823d6](https://github.com/yupanzi/kiro2claude/commit/1f823d66ab3cc44789fbb2ced23bed942d739874)), closes [#2](https://github.com/yupanzi/kiro2claude/issues/2)

## [1.5.1](https://github.com/yupanzi/kiro2claude/compare/v1.5.0...v1.5.1) (2026-08-05)


### Bug Fixes

* **core:** 孤儿 tool_use 补齐结果、漏账显式打标 ([eb9e3c3](https://github.com/yupanzi/kiro2claude/commit/eb9e3c3dd91a5dcbfc0efcb786ddc811bb989bb5))

# [1.5.0](https://github.com/yupanzi/kiro2claude/compare/v1.4.4...v1.5.0) (2026-08-03)


### Features

* **openai:** 支持 Codex code mode 与 freeform 工具 ([46968e5](https://github.com/yupanzi/kiro2claude/commit/46968e53e5741fcb739db3c4d307feddf546b8a8))

## [1.4.4](https://github.com/yupanzi/kiro2claude/compare/v1.4.3...v1.4.4) (2026-07-30)


### Bug Fixes

* **kiro:** 升 kiro-cli fixture 到 2.15.2，统一向上走查 ([2a63eb1](https://github.com/yupanzi/kiro2claude/commit/2a63eb1236c61f4347a48f6a1e788302a7d4a841))

## [1.4.3](https://github.com/yupanzi/kiro2claude/compare/v1.4.2...v1.4.3) (2026-07-30)


### Bug Fixes

* **kiro:** auto-capture 逐级向上查找 capture 脚本 ([8acf3f6](https://github.com/yupanzi/kiro2claude/commit/8acf3f68713b5283e58e57aac58c392c72d795ae))

## [1.4.2](https://github.com/yupanzi/kiro2claude/compare/v1.4.1...v1.4.2) (2026-07-30)


### Bug Fixes

* **core:** 上游 5xx 容量不足改判可重试 503 ([88af8a4](https://github.com/yupanzi/kiro2claude/commit/88af8a4940efb8862a2db528129e59f2f2193e20))

## [1.4.1](https://github.com/yupanzi/kiro2claude/compare/v1.4.0...v1.4.1) (2026-07-28)


### Bug Fixes

* **core:** 修流式无声截断、空流重试判据与请求日志噪声 ([69b492a](https://github.com/yupanzi/kiro2claude/commit/69b492a45d7ed3c48fe6632a8f6551750b609bc4)), closes [#21](https://github.com/yupanzi/kiro2claude/issues/21) [#22](https://github.com/yupanzi/kiro2claude/issues/22)

# [1.4.0](https://github.com/yupanzi/kiro2claude/compare/v1.3.0...v1.4.0) (2026-07-25)


### Features

* 新增 Claude Opus 5 模型支持 ([dae497c](https://github.com/yupanzi/kiro2claude/commit/dae497c49e7eb636ca3876a13fe9d42b48591854))

# [1.3.0](https://github.com/yupanzi/kiro2claude/compare/v1.2.0...v1.3.0) (2026-07-15)


### Features

* OpenAI 协议回包注入 plugin usage 扩展 ([7e3021f](https://github.com/yupanzi/kiro2claude/commit/7e3021f7122cf488b6ce658c949faca5e0c6c8e4))
* 工具描述长度上限与断连主动 abort 上游 ([09bfacb](https://github.com/yupanzi/kiro2claude/commit/09bfacb5cecb6b8141988290d6cf8fc6d0ec857c))

# [1.2.0](https://github.com/yupanzi/kiro2claude/compare/v1.1.0...v1.2.0) (2026-07-14)


### Features

* GPT-5.6 credit 锚定反演 ([7ec15ed](https://github.com/yupanzi/kiro2claude/commit/7ec15ede302b77886dabf17e02bd968e06e12231))

# [1.1.0](https://github.com/yupanzi/kiro2claude/compare/v1.0.0...v1.1.0) (2026-07-14)


### Features

* 新增 OpenAI 双协议兼容层(Chat Completions + Responses) ([04156df](https://github.com/yupanzi/kiro2claude/commit/04156dfa563453a27fcd5da7fee10879123f6ded))

# 1.0.0 (2026-07-12)


### Features

* 初始化 kiro2claude 项目 ([78461c2](https://github.com/yupanzi/kiro2claude/commit/78461c28d775befbe63535ea92bdde8dc130b2a3))
