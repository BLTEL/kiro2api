import { BasePlugin, type PluginContext } from '@kiro2claude/plugin-api';
import { createRequestAuditHandler } from './audit.js';
import { parseConfig } from './config.js';
import { EMPTY_KEYWORD_SET, loadKeywordsFile } from './keywords.js';

/**
 * @kiro2claude/plugin-security-audit — audit the current user turn before it
 * goes upstream. Disabled by default.
 *
 * Sub-item 2 (this commit): local rules — keyword list and credential scan —
 * evaluated through the plugin-api 1.1 `onRequestAudit` hook. `observe` records
 * a hit and lets the request through; `pre_block` answers with the configured
 * 4xx and the neutral reject message.
 *
 * The plugin never imports core internals; the only contract it uses is
 * `@kiro2claude/plugin-api`. The keyword list lives outside the repository and
 * is configured by path; the repository ships no list (a public list is a
 * public bypass list). Logs carry the verdict, category and a 12-char hash
 * prefix only — never the user text, the matched keyword or a credential.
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
    ctx.registerHook.onRequestAudit(createRequestAuditHandler(config, keywords, ctx.logger));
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
      },
      'plugin-security-audit: registered request audit hook',
    );
  }
}

export default new SecurityAuditPlugin();
