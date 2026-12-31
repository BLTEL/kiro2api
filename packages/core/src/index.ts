/**
 * kiro2claude 主入口
 *
 * 职责：加载配置和凭据（全部来自环境变量），启动 Fastify 服务，挂载
 * Claude 兼容路由和 Kiro 用量透传路由。
 *
 * kiro2claude 只支持 kiro-cli device code authentication
 * （Builder ID 或 IAM Identity Center，详见
 * <https://kiro.dev/docs/cli/authentication/>）。
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertApiVersion,
  type PluginContext,
  parseEnvBool,
  type UsageLimitsProvider,
} from '@kiro2claude/plugin-api';
import Fastify from 'fastify';
import { closeCacheSim, initCacheSim } from './claude/cache-sim/meter.js';
import { initGptContextWindow } from './claude/converter.js';
import { ClientKeyStore } from './keys/client-key-store.js';
import { clientKeyUsageHook } from './keys/client-key-usage.js';
import { runStartupAutoCapture } from './kiro/auto-capture.js';
import { runBootstrapLogin } from './kiro/bootstrap-login.js';
import { verifyInstalledKiroCliVersion } from './kiro/cli-version.js';
import { loadCredentialsFromEnv } from './kiro/credentials-loader.js';
import { setReasoningTokenStore } from './kiro/prompt-tokens.js';
import { KiroProvider } from './kiro/provider.js';
import { SingleTokenManager } from './kiro/token-manager.js';
import type { TokenSource } from './kiro/token-source.js';
import { loadConfigFromEnv } from './model/config.js';
import { DEFAULT_GPT_CONTEXT_WINDOW } from './model/schemas/config-schema.js';
import { CapabilityRegistry, discoverPlugins, HookBus } from './plugin-host/index.js';
import { AccountPool, placeholderName } from './pool/account-pool.js';
import { AccountStore } from './pool/account-store.js';
import { DeviceLoginManager } from './pool/device-login.js';
import { EgressRegistry } from './pool/egress-registry.js';
import { entryFromDraft, RequestLogStore } from './request-log/store.js';
import { requestLogUsage } from './request-log/usage.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerClaudeRoutes } from './routes/claude.js';
import { gatewayErrorHandler } from './routes/error-handler.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerKiroRoutes } from './routes/kiro.js';
import { registerOpenAiRoutes } from './routes/openai.js';
import { getLogger, logger } from './shared/logger.js';
import { findUpwards } from './shared/paths.js';
import {
  generateReqId,
  getRequestContext,
  type RequestContext,
  requestContextStorage,
} from './shared/request-context.js';
import { noteErrorResponseBody, noteRequestLog, setRequestLogSink } from './shared/request-log.js';
import { initCountTokensConfig } from './token.js';

/**
 * Resolve the directory whose `node_modules/` holds the plugin packages. All
 * first-party plugins (metering, derived) are ordinary dependencies of core, so
 * they resolve from node_modules exactly like third-party npm plugins.
 *
 * Anchored on THIS module's location, never cwd — cwd is user-mountable (the
 * container's WORKDIR=/data). Nesting depth differs per layout (dev:
 * packages/core/{src,dist} → node_modules under packages/core; container:
 * /app/dist → /app), so the walk-up in shared/paths.ts does the work.
 * `KIRO2CLAUDE_PLUGIN_ROOT` (`config.pluginRoot`) overrides everything; the cwd-based
 * path is a last-resort fallback for test envs where import.meta.url is unavailable.
 */
function resolvePluginRoot(pluginRoot: string | undefined): string {
  if (pluginRoot) {
    return path.resolve(pluginRoot);
  }
  try {
    const from = path.dirname(fileURLToPath(import.meta.url));
    // marker semantics: we want the ancestor that HOLDS node_modules, not the path to it
    const { hit } = findUpwards(from, 'node_modules');
    if (hit) return hit.dir;
  } catch {
    // import.meta.url unavailable in some test environments — fall through.
  }
  return path.resolve(process.cwd(), '..', '..');
}

async function main(): Promise<void> {
  // 1. 加载服务配置
  let config: ReturnType<typeof loadConfigFromEnv>;
  try {
    config = loadConfigFromEnv();
  } catch (e) {
    logger.error(`加载配置失败: ${(e as Error).message}`);
    process.exit(1);
  }
  // GPT-5.6 context window 是 contextUsagePercentage → input_tokens 的乘数,放在最早
  // 可能点(config 刚就绪)落定,后面每一步都不必再关心它。
  // 只在偏离默认时出声:默认值下每次启动打一行零信息量,值得报警的是某台机器被覆盖。
  initGptContextWindow(config.gptContextWindow);
  if (config.gptContextWindow !== DEFAULT_GPT_CONTEXT_WINDOW) {
    logger.warn(
      `GPT-5.6 context window 覆盖为 ${config.gptContextWindow}(默认 ${DEFAULT_GPT_CONTEXT_WINDOW})`,
    );
  }

  // 1.5. 首次启动 bootstrap：SQLite DB 不存在且设置了 KIRO2CLAUDE_LOGIN_START_URL 时，
  // spawn `kiro-cli login --use-device-flow` 引导用户在外部浏览器完成 device
  // code 认证。认证成功后才有 SQLite DB 可以加载
  if (config.sqliteDbPath && config.loginStartUrl) {
    const bootstrap = await runBootstrapLogin({
      sqliteDbPath: config.sqliteDbPath,
      bin: config.kiroCliBin ?? 'kiro-cli',
      startUrl: config.loginStartUrl,
      region: config.loginRegion ?? config.region,
      license: config.loginLicense,
      timeoutMs: config.loginTimeoutMs,
    });
    if (bootstrap.status === 'failed') {
      logger.error(`bootstrap-login 失败，无法继续启动: ${bootstrap.message}`);
      process.exit(1);
    }
    logger.info(`bootstrap-login: ${bootstrap.message}`);
  }

  // 2. 加载 kiro-cli SQLite 凭据。号池模式下 SQLite 可选：没有就只用 accounts.json 里的账号。
  const poolMode = Boolean(config.adminKey || config.accountsFile);
  let loaded: ReturnType<typeof loadCredentialsFromEnv> | undefined;
  if (!poolMode || config.sqliteDbPath) {
    try {
      loaded = loadCredentialsFromEnv();
    } catch (e) {
      if (!poolMode) {
        logger.error(`加载凭据失败: ${(e as Error).message}`);
        process.exit(1);
      }
      logger.warn(
        `号池模式：kiro-cli SQLite 凭据未加载，只使用 accounts 文件中的账号: ${(e as Error).message}`,
      );
    }
  }

  const apiKey = config.apiKey;

  // 2.5. 号池出口(/admin「出口分流」里添加,存在 accounts 文件同目录的 egress.json):
  // 每个账号走自己的出口。要在账号刷新 token 之前起好,vless 节点等各自的 xray 就绪。
  let egress: EgressRegistry | undefined;
  if (poolMode) {
    egress = new EgressRegistry(
      path.join(path.dirname(path.resolve(config.accountsFile ?? 'accounts.json')), 'egress.json'),
      { maxSockets: config.upstreamMaxSockets },
    );
    try {
      await egress.start();
    } catch (e) {
      logger.error(`读取出口文件 ${egress.filePath} 失败: ${(e as Error).message}`);
      process.exit(1);
    }
    const rows = egress.list();
    if (rows.length > 1) {
      const list = rows.map((r) => `${r.name}(${r.summary}${r.ready ? '' : ',未就绪'})`).join(', ');
      logger.info(`号池出口：${list}`);
    }
  }

  // 3. 构建 token 来源（单凭据 SingleTokenManager 或号池 AccountPool）和 KiroProvider
  let tokenManager: TokenSource;
  let pool: AccountPool | undefined;
  try {
    if (poolMode) {
      const store = new AccountStore(config.accountsFile ?? 'accounts.json');
      store.load();
      pool = new AccountPool(config, store, loaded);
      tokenManager = pool;
      logger.info(`号池模式：${pool.list().length} 个账号，accounts 文件 ${store.filePath}`);
    } else if (loaded) {
      tokenManager = new SingleTokenManager(config, loaded.credentials, loaded.source);
    } else {
      throw new Error('no credential source');
    }
  } catch (e) {
    logger.error(`创建 Token 管理器失败: ${(e as Error).message}`);
    process.exit(1);
  }

  const kiroProvider = new KiroProvider(tokenManager);

  // 3.5. 启动期 auto-capture（仅当 KIRO2CLAUDE_AUTO_CAPTURE_PROFILE=true 时生效）
  const autoCapture = runStartupAutoCapture({
    enabled: config.autoCaptureProfile,
    kiroCliBin: config.kiroCliBin,
  });
  if (autoCapture.status === 'success') {
    logger.info(`auto-capture: ${autoCapture.message} -> ${autoCapture.profilePath}`);
  } else if (autoCapture.status === 'failed') {
    logger.warn(`auto-capture 失败，继续使用仓库 fixture / 内置 fallback: ${autoCapture.message}`);
  }

  // 3.6. 本机 kiro-cli 版本校验
  //
  // 期望版本来自 fixtures/kiro-cli-profile.json 的 kiroCliVersion（版本号的
  // 唯一真相源）。本机 kiro-cli 二进制版本和期望版本不一致时：
  //   - 默认 warn 继续启动（开发者升级 kiro-cli 的中间态会落到这里）
  //   - 设置 KIRO2CLAUDE_REQUIRE_CLI_VERSION=true 升级为 error+exit（严格模式）
  //
  // missing 状态（本机找不到 kiro-cli）只在需要它的路径下才告警——纯 SQLite
  // 直读模式无需本机二进制，静默通过。
  //
  // expected-unknown 状态（fixture 未加载，FALLBACK_PROFILE 返回 'unknown'）：
  // 这是 fixture 缺失的配置问题，不是版本不一致。默认 warn，严格模式 fail——
  // 因为严格模式语义是"我要校验"，无法校验时也应当 fail。
  const versionCheck = verifyInstalledKiroCliVersion({ bin: config.kiroCliBin });
  const needsCli = Boolean(config.autoCaptureProfile || config.loginStartUrl);
  switch (versionCheck.status) {
    case 'ok':
      logger.info(`kiro-cli 版本校验通过: ${versionCheck.actual}`);
      break;
    case 'missing':
      if (needsCli) {
        const msg =
          `本机找不到 kiro-cli (bin=${versionCheck.bin})，` +
          `但 auto-capture/bootstrap-login 需要它（期望版本 ${versionCheck.expected}）`;
        if (config.requireCliVersion) {
          logger.error(`${msg}，KIRO2CLAUDE_REQUIRE_CLI_VERSION=true 阻断启动`);
          process.exit(1);
        }
        logger.warn(msg);
      }
      break;
    case 'mismatch': {
      const msg =
        `本机 kiro-cli ${versionCheck.actual} 与期望 ${versionCheck.expected} 不一致 ` +
        `(参见 fixtures/kiro-cli-profile.json)`;
      if (config.requireCliVersion) {
        logger.error(`${msg}，KIRO2CLAUDE_REQUIRE_CLI_VERSION=true 阻断启动`);
        process.exit(1);
      }
      logger.warn(msg);
      break;
    }
    case 'expected-unknown': {
      const msg =
        `kiro-cli 期望版本未知 (fixture 未加载，FALLBACK_PROFILE 返回 'unknown')，` +
        `无法做版本校验`;
      if (config.requireCliVersion) {
        logger.error(`${msg}，KIRO2CLAUDE_REQUIRE_CLI_VERSION=true 阻断启动`);
        process.exit(1);
      }
      logger.warn(msg);
      break;
    }
  }

  // 4. 启动自检：主动调 acquireContext() 触发一次 lazy refresh 路径
  //
  // 动机：AWS SSO OIDC 的 refresh_token 服务端 TTL 对客户端不可见，所以
  // "refresh_token 还活着吗"只能通过实际发一次 refresh 请求来判断。启动时主动
  // 做一次，能把"token 失效"这类故障从"用户第一个请求到来时"提前到"服务启动
  // 时刻"暴露，便于运维诊断。失败不硬挂（log warn）——后续请求仍会走 lazy
  // refresh 路径，给故障恢复留出窗口。
  try {
    if (pool) {
      await pool.warmup();
      // 额度耗尽被自动停用的号:到了上游重置时间就启用并重查(启动时先扫一遍,之后每分钟)。
      await pool.sweepAutoEnable();
      pool.startAutoEnable();
      const usable = pool.list().filter((a) => a.status === 'ok').length;
      logger.info(`启动自检完成：号池 ${usable}/${pool.list().length} 个账号可用`);
      // 订阅会在后台变(升级 / 到期降为免费),可用模型跟着变:每 6 小时重查一次。
      const accountPool = pool;
      setInterval(() => void accountPool.refreshAllModels(), 6 * 3_600_000).unref();
    } else {
      await tokenManager.acquireContext();
      logger.info('启动自检完成：凭据就绪');
    }
  } catch (e) {
    logger.warn(
      `启动自检未能获取可用凭据：${(e as Error).message}。将依赖请求到来时的 lazy refresh。`,
    );
  }

  // 4.4. 初始化 plugin host 基础设施（HookBus + CapabilityRegistry）。
  //      插件（含内置 metering / derived）在第 8 步发现并注册。
  const hookBus = new HookBus();
  const capabilities = new CapabilityRegistry();

  // 暴露 'usage-limits' capability：插件通过 ctx.getCapability
  // 取，避免直接依赖 SingleTokenManager 这个 kiro-specific 类。
  const usageLimitsProvider: UsageLimitsProvider = {
    async getUsageLimits() {
      // 号池：各账号最近一次从上游查到的额度之和，不逐个打上游。
      if (pool) return pool.aggregateQuota();
      const raw = await tokenManager.getUsageLimits();
      const breakdown = raw.usageBreakdownList?.[0];
      const limit = breakdown?.usageLimitWithPrecision ?? breakdown?.usageLimit ?? 0;
      const current = breakdown?.currentUsageWithPrecision ?? breakdown?.currentUsage ?? 0;
      return { limit, current };
    },
  };
  capabilities.register('usage-limits', usageLimitsProvider);

  // 号池：把每个请求的上游 credits 记到实际服务它的账号上。
  if (pool) {
    const accountPool = pool;
    hookBus.registerUsageFinish('core:account-pool', (event) => {
      const accountId = getRequestContext()?.accountId;
      const credits = event.getMeta<number>('kiro.creditsUsed');
      if (accountId && typeof credits === 'number') accountPool.recordCredits(accountId, credits);
    });
  }

  // 4.5. 请求日志(/admin「请求日志」):号池 + 管理密钥时启用,每个模型请求一行元数据,不存正文。
  let requestLog: RequestLogStore | undefined;
  if (pool && config.adminKey && config.requestLogDays > 0) {
    const file =
      config.requestLogFile ??
      path.join(path.dirname(path.resolve(config.accountsFile ?? 'accounts.json')), 'requests.db');
    try {
      const store = new RequestLogStore(file);
      const accountPool = pool;
      const retentionMs = config.requestLogDays * 86_400_000;
      const prune = (): void => {
        try {
          store.prune(Date.now() - retentionMs);
        } catch (e) {
          logger.warn({ err: (e as Error).message }, 'request log prune failed');
        }
      };
      prune();
      setInterval(prune, 3_600_000).unref();
      const rename = (id: string, from: string, to: string): void => {
        try {
          store.renameAccount(id, from, to);
        } catch (e) {
          logger.warn({ err: (e as Error).message }, 'request log rename failed');
        }
      };
      for (const a of accountPool.list()) rename(a.id, placeholderName(a.id), a.name);
      accountPool.onRename(rename);
      setRequestLogSink((draft) =>
        store.insert(entryFromDraft(draft, (id) => accountPool.nameOf(id))),
      );
      setReasoningTokenStore({
        get: (key) => store.getReasoningTokens(key),
        put: (key, record) => store.putReasoningTokens(key, record),
      });
      requestLog = store;
      logger.info(`请求日志：${store.filePath}，保留 ${config.requestLogDays} 天`);
    } catch (e) {
      logger.warn(`请求日志未启用：${(e as Error).message}`);
    }
  }

  // 4.6. 客户端 Key(多 Key):号池 + 管理密钥时启用。系统 Key(KIRO2CLAUDE_API_KEY)照旧可用、
  // 不进这个文件;文件不存在 = 没有别的 Key,行为和以前一样。读不了就不启动:带着空列表跑会让
  // 所有客户端 Key 401,之后的写入还会覆盖掉原文件。单凭据模式不启用。
  let clientKeys: ClientKeyStore | undefined;
  if (pool && config.adminKey) {
    clientKeys = new ClientKeyStore(
      config.clientKeysFile ??
        path.join(
          path.dirname(path.resolve(config.accountsFile ?? 'accounts.json')),
          'client-keys.json',
        ),
    );
    try {
      clientKeys.load();
    } catch (e) {
      logger.error(`读取客户端 Key 文件 ${clientKeys.filePath} 失败: ${(e as Error).message}`);
      process.exit(1);
    }
    const n = clientKeys.list().length;
    if (n > 0) logger.info(`客户端 Key：${n} 个，文件 ${clientKeys.filePath}`);
  }

  // 4.7. 下游模拟缓存(claude/cache-sim):按客户端请求里的 cache_control 模拟 Anthropic 的
  // prompt cache 给下游计费看,只作用于 Claude Messages 两个端点。默认关,关闭时 wire 上的
  // 字节与没有这个功能时完全一样。和网关自己的精确记账是两套东西、互不读写。
  if (config.cacheSimMode !== 'off') {
    const file =
      config.cacheSimFile ??
      path.join(
        path.dirname(path.resolve(config.accountsFile ?? 'accounts.json')),
        'cache-sim.json',
      );
    initCacheSim({
      mode: config.cacheSimMode,
      readRatio: config.cacheSimReadRatio,
      ttlFloorS: config.cacheSimTtlFloorS,
      maxEntries: config.cacheSimMaxEntries,
      file,
    });
    if (config.cacheSimMode === 'fixed_ratio') {
      // 合成值,与上游真实缓存无关 —— 毛利只能看请求日志里的精确数对 credits。
      logger.info(
        `下游模拟缓存：固定比例模式，缓存读占 ${config.cacheSimReadRatio}，不读写账本；报的数与上游真实缓存无关`,
      );
    } else {
      logger.info(
        `下游模拟缓存：按客户端 cache_control 模拟，账本 ${file}，条目有效期下限 ${config.cacheSimTtlFloorS} 秒`,
      );
    }
    // wire 上的优先级是「插件覆写 > 模拟值 > 精确记账」,所以 derived 的覆写模式一开,
    // 模拟值就被整段盖掉、这个开关形同虚设。两者都开多半是配错了,启动时说一声。
    if (parseEnvBool(process.env.KIRO2CLAUDE_DERIVED_OVERRIDE)) {
      logger.warn(
        '下游模拟缓存与 KIRO2CLAUDE_DERIVED_OVERRIDE 同时开启：插件覆写优先，模拟值不会出现在 usage 上',
      );
    }
  }

  // 5. 初始化 count_tokens 配置
  initCountTokensConfig({
    apiUrl: config.countTokensApiUrl,
    apiKey: config.countTokensApiKey,
    authType: config.countTokensAuthType,
  });

  // 6. 构建 Fastify 应用
  //
  // `forceCloseConnections: 'idle'` —— 优雅关闭时立即关掉 idle keep-alive
  // 连接，同时让 active 请求自然完成。设 `true` 会强杀活动请求，导致长流
  // 响应被无故切断；留空（false）则 idle 连接也会被保留，SIGTERM 后 app.close
  // 可能被一个空闲连接卡住超时。`'idle'` 是两者之间的正解。
  // `disableRequestLogging: true` —— 关掉 Fastify 内置的 `incoming request` +
  // `request completed`。下面的 onResponse hook 记的是同一件事,且多带 reqId
  // (串起整条请求链路)与 duration_ms。两者并存时每请求三行、其中两行都叫
  // "request completed":不只是体积,按 incoming/completed 配对做的分析会稳定
  // 算错。method/url 补进自定义那条 → 每请求一行,信息不减。
  const app = Fastify({
    loggerInstance: logger,
    bodyLimit: config.requestBodyLimitBytes, // KIRO2CLAUDE_REQUEST_BODY_LIMIT_MB,默认 50 MB
    forceCloseConnections: 'idle',
    disableRequestLogging: true,
  });

  // 6.1. 全局错误处理器:handler 没接住的异常 / 请求体解析失败 / 请求体超限,按路由前缀出
  // Claude 或 OpenAI 错误体,文案中性、不带 err.message。必须在任何 app.register 之前设:
  // 每条路由在定义时记下当时的处理器,之后再设对已定义的路由不生效。见 routes/error-handler.ts 头注释。
  app.setErrorHandler(gatewayErrorHandler);

  // 6.5. 请求级上下文 hook：生成 reqId、包裹 AsyncLocalStorage、记录请求完成日志
  app.addHook('onRequest', (request, reply, done) => {
    const reqId = (request.headers['x-request-id'] as string) || generateReqId();
    reply.header('x-request-id', reqId);
    const ctx: RequestContext = { reqId, startTime: Date.now() };
    // 号池在途计数:流式响应要到连接关闭才算结束,所以挂在 close 上而不是 handler 返回时。
    reply.raw.once('close', () => {
      ctx.closed = true;
      ctx.poolLease?.release();
    });
    requestContextStorage.run(ctx, done);
  });

  app.addHook('onResponse', (request, reply, done) => {
    const ctx = getRequestContext();
    if (ctx) {
      const duration = Date.now() - ctx.startTime;
      // method/url 原本只在 Fastify 内置的 `incoming request` 里出现;内置日志
      // 已关闭(见上),故在这里补齐——否则请求路径在日志中不可见。
      // pool_pick(号池为什么选这个号,取值见 `PoolPick`)只在号池模式下有,has_session 只在
      // Claude 路由有,client_key_id 只在非系统 Key 的请求上有,audit(插件请求前审计的结论)
      // 只在有插件注册审计钩子时有;pino 丢弃 undefined,其它请求这一行不变。
      getLogger().info({
        msg: 'request completed',
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        duration_ms: duration,
        pool_pick: ctx.poolPick,
        has_session: ctx.hasSession,
        client_key_id: ctx.clientKey?.id,
        audit: ctx.audit,
      });
    }
    done();
  });

  // 请求日志:记下 >= 400 响应体里的错误类型与(中性)文案。
  app.addHook('onSend', (_request, reply, payload, done) => {
    if (reply.statusCode >= 400 && typeof payload === 'string') noteErrorResponseBody(payload);
    done(null, payload);
  });

  // 7. 路由注册
  //
  // 各组路由各自走独立的 `fastify.register` 作用域，prefix 由这里集中定义，让 index.ts
  // 成为所有 URL 路径的唯一索引。鉴权 hook(onRequest)由各路由文件挂在自己的作用域里，
  // 只影响该作用域内的路由，所以 health（无鉴权）和 Claude/OpenAI/Kiro（有鉴权）互不影响。
  await app.register(registerHealthRoutes);

  // 两组下游兼容路由共用同一套 handler 依赖，只在 /api 作用域多打一个请求级
  // 标记（见下）——所以 deps 抽成一个 const 复用，避免两处漂移。
  const claudeRouteDeps = {
    apiKey,
    clientKeys,
    kiroProvider,
    extractThinking: config.extractThinking,
    identityOverride: config.identityOverride,
    rejectUnsupportedDocuments: config.rejectUnsupportedDocuments,
    toolDescriptionMaxLen: config.toolDescriptionMaxLen,
    abortUpstreamOnDisconnect: config.abortUpstreamOnDisconnect,
    emptyStreamRetries: config.emptyStreamRetries,
    captureEmptyDir: config.captureEmptyDir,
    toolCallTextRescue: config.toolCallTextRescue,
    hookBus,
    bodyLimit: config.requestBodyLimitBytes,
  };

  // 完整 wire 端点：usage 含 plugin 注入的扩展（如 `usage.kiro_metering`）。
  await app.register(
    async (instance) => {
      await registerClaudeRoutes(instance, claudeRouteDeps);
    },
    { prefix: '/claude/v1' },
  );

  // 「去泄漏」镜像端点：同一套 handler，但作用域 preHandler 打上请求级标记
  // `stripPluginUsage`，让 `buildClaudeUsagePayload` 跳过 plugin 注入的 usage 扩展
  // ——产出纯标准 Anthropic usage（无 `kiro_metering` 等 `kiro_*` 字段）。metering
  // 计量仍照常累计，只是不上 wire。Claude SDK client 把 base URL 指到 `.../api/claude`
  // 即可（SDK 自动补 `/v1/messages`）。
  await app.register(
    async (instance) => {
      instance.addHook('preHandler', (_request, _reply, done) => {
        const ctx = getRequestContext();
        if (ctx) ctx.stripPluginUsage = true;
        done();
      });
      await registerClaudeRoutes(instance, claudeRouteDeps);
    },
    { prefix: '/api/claude/v1' },
  );

  // OpenAI Chat Completions 兼容端点。与 `/claude/v1` + `/api/claude/v1` 同构:
  // `/openai/v1` = 完整 usage,`/api/openai/v1` = 去泄漏镜像(同一 stripPluginUsage
  // 标记)。deps 复用 claudeRouteDeps(与 Claude 完全同集)。OpenAI SDK 把 base_url
  // 指到 `.../openai/v1` 即自动补 `/chat/completions`。
  await app.register(
    async (instance) => {
      await registerOpenAiRoutes(instance, claudeRouteDeps);
    },
    { prefix: '/openai/v1' },
  );

  await app.register(
    async (instance) => {
      instance.addHook('preHandler', (_request, _reply, done) => {
        const ctx = getRequestContext();
        if (ctx) ctx.stripPluginUsage = true;
        done();
      });
      await registerOpenAiRoutes(instance, claudeRouteDeps);
    },
    { prefix: '/api/openai/v1' },
  );

  await app.register(
    async (instance) => {
      await registerKiroRoutes(instance, { apiKey, tokenManager });
    },
    { prefix: '/kiro' },
  );

  if (pool && egress && config.adminKey) {
    const adminDeps = {
      adminKey: config.adminKey,
      apiKey,
      pool,
      logins: new DeviceLoginManager(pool),
      egress,
      requestLog,
    };
    await app.register(
      async (instance) => {
        await registerAdminRoutes(instance, adminDeps);
      },
      { prefix: '/admin' },
    );
  } else if (pool) {
    logger.warn('号池模式未设置 KIRO2CLAUDE_ADMIN_KEY：/admin 管理页不启用');
  }

  // 8. Plugin discovery + registration.
  //
  // Source: node_modules packages with keyword 'kiro2claude-plugin'. First-party
  // bundled plugins (metering, derived) are core dependencies, so they resolve
  // from node_modules exactly like third-party plugins.
  //
  // Plugin failures are isolated; the host still boots with the remaining
  // plugins. Capabilities (e.g. 'usage-limits') are already registered above.
  const repoRoot = resolvePluginRoot(config.pluginRoot);
  // Base context shared across all plugins. `registerHook` is bound per-plugin
  // inside the loop below so hook callbacks land in the hook bus under their
  // actual plugin name — that's the only context field that varies per plugin.
  const pluginCtxBase: Omit<PluginContext, 'registerHook'> = {
    // Cast: core configures Fastify with pino's Logger type, but plugin-api
    // declares the default FastifyBaseLogger surface (no pino leakage).
    // Structurally the methods plugins use are identical.
    app: app as unknown as PluginContext['app'],
    logger: getLogger() as unknown as PluginContext['logger'],
    env: process.env,
    apiKey,
    getCapability: <T>(name: string) => capabilities.get<T>(name),
  };
  try {
    const discovered = await discoverPlugins({
      nodeModulesRoot: path.join(repoRoot, 'node_modules'),
      logger: pluginCtxBase.logger,
    });
    for (const { plugin } of discovered) {
      const scopedCtx: PluginContext = {
        ...pluginCtxBase,
        registerHook: hookBus.registrarFor(plugin.name),
      };
      try {
        // 拒绝 apiVersion 与 host 主版本不兼容的 plugin(契约保证;loader 发现期不校验
        // 取值,只校验是字符串)。抛错落入下方 catch → 跳过该 plugin 并 warn,不崩 boot。
        assertApiVersion(plugin);
        await plugin.register(scopedCtx);
        getLogger().info({ plugin: plugin.name, version: plugin.version }, 'plugin registered');
      } catch (err) {
        getLogger().warn(
          { plugin: plugin.name, err: err instanceof Error ? err.message : String(err) },
          'plugin registration failed',
        );
      }
    }
    if (discovered.length === 0) {
      getLogger().info('no plugins discovered — running with bare core');
    }
  } catch (err) {
    getLogger().error(
      { err: err instanceof Error ? err.message : String(err) },
      'plugin discovery failed — running with bare core',
    );
  }

  // 注册在所有插件之后:hook 按注册顺序执行,这样能读到 derived 插件覆写后的缓存拆分。
  // 客户端 Key 的 credits 在这里累加(失败、断连也算),token 和调用次数在请求结束时记。
  if (clientKeys) {
    hookBus.registerUsageFinish('core:client-keys', clientKeyUsageHook(clientKeys));
  }
  if (requestLog) {
    hookBus.registerUsageFinish('core:request-log', (event) => {
      noteRequestLog({ usage: requestLogUsage(event) });
    });
  }

  // 9. 启动服务器
  const addr = `${config.host}:${config.port}`;
  const maskedKey = `${apiKey.slice(0, Math.floor(apiKey.length / 2))}***`;

  logger.info(`启动 Claude API 端点: ${addr}`);
  logger.info(`API Key: ${maskedKey}`);

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (e) {
    logger.error(`服务器启动失败: ${(e as Error).message}`);
    process.exit(1);
  }

  // 打印完整注册的路由树；`listen` 之后 avvio 的 register 队列必然已排空。
  const routeTree = app.printRoutes({ commonPrefix: false });
  logger.info('可用路由:');
  for (const line of routeTree.split('\n')) {
    if (line.length > 0) logger.info(`  ${line}`);
  }

  // 10. 优雅关闭
  const shutdown = async () => {
    logger.info('正在关闭服务器...');
    try {
      await app.close();
    } catch (e) {
      logger.error(`关闭服务器失败: ${(e as Error).message}`);
    }
    clientKeys?.flush();
    // 模拟缓存账本:关停时再落一次盘,否则最后不到 60 秒的条目会丢。
    closeCacheSim();
    requestLog?.close();
    egress?.stopAll();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// ============================================================================
// 全局异常兜底
// ============================================================================
//
// `unhandledRejection` —— 后台异步操作泄漏的 Promise 拒绝。**不 exit**：
//   对长连接代理服务来说，单次异步泄漏比整个进程崩掉更温和。记录日志让运维
//   看到就够了。
//
// `uncaughtException` —— 同步异常穿透到 event loop。**必须 exit**：
//   Node 官方文档明确 warn 进程状态从此刻起不可推理（可能已经泄漏文件描述符、
//   锁、或持有不一致的内存状态），继续运行只会让故障更隐蔽。记录 fatal 后
//   `process.exit(1)`，让 Docker/systemd 的 restart 策略接管。
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandledRejection');
});

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaughtException');
  process.exit(1);
});

main().catch((e) => {
  logger.error({ err: e }, '致命错误');
  process.exit(1);
});
