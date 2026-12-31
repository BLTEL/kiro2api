import { BasePlugin, type PluginContext } from '@kiro2claude/plugin-api';
import { type AuditRuntime, createRequestAuditHandler } from './audit.js';
import { HashBlacklist } from './blacklist.js';
import { parseConfig } from './config.js';
import { EMPTY_KEYWORD_SET, loadKeywordsFile } from './keywords.js';
import { ModerationClient } from './moderation.js';
import { OBSERVE_QUEUE_CAPACITY, OBSERVE_QUEUE_WORKERS, ObserveQueue } from './observe-queue.js';
import { VerdictCache } from './verdict-cache.js';

const VERDICT_CACHE_MAX_ENTRIES = 100_000;

/**
 * @kiro2claude/plugin-security-audit — audit the current user turn before it
 * goes upstream. Disabled by default.
 *
 * Pipeline (issue #5): local keyword list and credential scan, then moderation
 * API verdicts guarded by a hash blacklist and an in-memory verdict cache.
 * `observe` records a hit and lets the request through (moderation runs in a
 * bounded background queue); `pre_block` waits for the moderation call and
 * answers with the configured 4xx and the neutral reject message.
 *
 * The plugin never imports core internals; the only contract it uses is
 * `@kiro2claude/plugin-api`. The keyword list lives outside the repository and
 * is configured by path; the repository ships no list (a public list is a
 * public bypass list). Logs carry the verdict, category and a 12-char hash
 * prefix only — never the user text, a matched keyword, a credential, the API
 * key or the moderation response body.
 */
class SecurityAuditPlugin extends BasePlugin {
  readonly name = 'security-audit';
  readonly version = '1.0.0';

  register(ctx: PluginContext): void {
    const config = parseConfig(ctx.env, ctx.logger);
    if (!config.enabled) {
      ctx.logger.info({ enabled: false }, 'plugin-security-audit: disabled');
      return;
    }
    if (ctx.registerHook.onRequestAudit === undefined) {
      ctx.logger.warn(
        { required_api: 'onRequestAudit' },
        'plugin-security-audit: host does not support onRequestAudit (plugin-api < 1.1); no requests will be audited',
      );
      return;
    }

    const keywords =
      config.keywordMode === 'api_only'
        ? EMPTY_KEYWORD_SET
        : loadKeywordsFile(config.keywordsFile, ctx.logger);

    let runtime: AuditRuntime | undefined;
    if (config.keywordMode !== 'keyword_only') {
      const client = new ModerationClient({
        apiKey: config.apiKey,
        baseUrl: config.apiBaseUrl,
        model: config.apiModel,
        timeoutMs: config.apiTimeoutMs,
        maxInflight: config.apiMaxInflight,
        proxyUrl: config.apiProxyUrl,
        thresholds: config.thresholds,
      });
      const cache = new VerdictCache({
        ttlMs: config.verdictCacheSecs * 1_000,
        maxEntries: VERDICT_CACHE_MAX_ENTRIES,
        configSignature: JSON.stringify({
          base_url: config.apiBaseUrl,
          model: config.apiModel,
          thresholds: config.thresholds,
        }),
      });
      const blacklist = new HashBlacklist({
        filePath: config.hashBlacklist ? config.dbFile : '',
        logger: ctx.logger,
      });
      const observeQueue = new ObserveQueue({
        capacity: OBSERVE_QUEUE_CAPACITY,
        workers: OBSERVE_QUEUE_WORKERS,
        logger: ctx.logger,
      });
      runtime = {
        moderate: (input) => client.moderate(input),
        cache,
        blacklist,
        observeQueue,
      };
      ctx.app.addHook('onClose', async () => {
        blacklist.close();
      });
    }

    ctx.registerHook.onRequestAudit(
      createRequestAuditHandler(config, keywords, ctx.logger, runtime),
    );
    ctx.logger.info(
      {
        mode: config.mode,
        keyword_mode: config.keywordMode,
        models: [...config.models].join(','),
        keyword_count: keywords.size,
        credential_scan: config.credentialScan,
        credential_scan_min_indicators: config.credentialScanMinIndicators,
        max_text_chars: config.maxTextChars,
        reject_status: config.rejectStatus,
        api_key_set: config.apiKey !== '',
        api_model: config.apiModel,
        api_timeout_ms: config.apiTimeoutMs,
        api_max_inflight: config.apiMaxInflight,
        api_proxy_set: config.apiProxyUrl !== '',
        thresholds_enabled: Object.values(config.thresholds).filter((threshold) => threshold > 0)
          .length,
        fail_mode: config.failMode,
        hash_blacklist: config.hashBlacklist,
        db_file_set: config.dbFile !== '',
        verdict_cache_secs: config.verdictCacheSecs,
      },
      'plugin-security-audit: registered request audit hook',
    );
  }
}

export default new SecurityAuditPlugin();
