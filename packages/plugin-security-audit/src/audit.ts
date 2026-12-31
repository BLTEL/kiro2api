import type {
  PluginLogger,
  RequestAuditDecision,
  RequestAuditEvent,
  RequestAuditHook,
} from '@kiro2claude/plugin-api';
import type { AuditConfig } from './config.js';
import { scanCredentials } from './credential-scan.js';
import type { KeywordSet } from './keywords.js';
import { auditHash, localRuleText, truncateCodePoints } from './text.js';

/**
 * Local-rules part of the audit pipeline (issue #5 sub-item 2):
 *
 *   model scope → keywords → credential scan → allow
 *
 * The moderation API, verdict cache, hash blacklist and background queue are
 * layered on in sub-item 3. The host already cut the request down to the
 * current turn's user text blocks; this handler never sees system prompts,
 * earlier turns or tool results.
 */

const MAX_LABEL_PART_CHARS = 40;

/** Keep operator-provided category names printable and short enough for the host label (64 chars). */
export function sanitizeLabelPart(value: string): string {
  const cleaned = value.replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '');
  return truncateCodePoints(cleaned, MAX_LABEL_PART_CHARS) || 'unknown';
}

function hitDecision(
  config: AuditConfig,
  logger: PluginLogger,
  event: RequestAuditEvent,
  hashPrefix: string,
  source: string,
  category: string,
): RequestAuditDecision {
  const safeCategory = sanitizeLabelPart(category);
  logger.info(
    {
      verdict: 'hit',
      source,
      category: safeCategory,
      hash_prefix: hashPrefix,
      mode: config.mode,
      action: config.mode === 'pre_block' ? 'reject' : 'observe',
      request_id: event.reqId,
    },
    'plugin-security-audit: request matched local rules',
  );
  if (config.mode === 'pre_block') {
    return {
      action: 'reject',
      status: config.rejectStatus,
      message: config.rejectMessage,
      label: `${source}:${safeCategory}`,
    };
  }
  return { action: 'allow', label: `observe:${source}:${safeCategory}` };
}

export function createRequestAuditHandler(
  config: AuditConfig,
  keywords: KeywordSet,
  logger: PluginLogger,
): RequestAuditHook {
  return (event: RequestAuditEvent): RequestAuditDecision => {
    const model = event.upstreamModel;
    if (model === undefined || !config.models.has(model)) {
      logger.debug?.(
        {
          verdict: 'skip',
          reason: 'model_out_of_scope',
          upstream_model: model ?? 'unknown',
          request_id: event.reqId,
        },
        'plugin-security-audit: model not in scope, skipping audit',
      );
      return { action: 'allow', label: 'skip:model' };
    }

    const text = localRuleText(event.lastUserTextBlocks);
    if (text === '') {
      logger.debug?.(
        { verdict: 'skip', reason: 'no_text', request_id: event.reqId },
        'plugin-security-audit: no user text to audit',
      );
      return { action: 'allow', label: 'skip:empty' };
    }

    const hashPrefix = auditHash(event.lastUserTextBlocks, config.maxTextChars).slice(0, 12);

    if (config.keywordMode !== 'api_only') {
      const keyword = keywords.find(text);
      if (keyword !== undefined) {
        return hitDecision(config, logger, event, hashPrefix, 'keyword', keyword.category);
      }
      if (config.credentialScan) {
        const credential = scanCredentials(text, config.credentialScanMinIndicators);
        if (credential.hit) {
          return hitDecision(config, logger, event, hashPrefix, 'credential', 'credential');
        }
      }
    }

    logger.debug?.(
      {
        verdict: 'clean',
        hash_prefix: hashPrefix,
        mode: config.mode,
        request_id: event.reqId,
      },
      'plugin-security-audit: no local rule matched',
    );
    return { action: 'allow', label: 'clean' };
  };
}
