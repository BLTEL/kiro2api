import type {
  PluginLogger,
  RequestAuditDecision,
  RequestAuditEvent,
  RequestAuditHook,
} from '@kiro2claude/plugin-api';
import type { HashBlacklist } from './blacklist.js';
import type { AuditConfig } from './config.js';
import { scanCredentials } from './credential-scan.js';
import type { KeywordSet } from './keywords.js';
import type { ModerationOutcome } from './moderation.js';
import type { ObserveQueue } from './observe-queue.js';
import { auditHash, localRuleText, truncateCodePoints } from './text.js';
import type { VerdictCache } from './verdict-cache.js';

/**
 * Audit pipeline (issue #5 sub-items 2 + 3), evaluated in this order:
 *
 *   model scope → keywords → credential scan → hash blacklist → verdict cache
 *   → moderation API
 *
 * The first hit wins. `keyword_only` stops after the local rules;
 * `api_only` skips the local rules; `keyword_and_api` runs both halves.
 * `observe` records a hit and lets the request through (API calls are queued in
 * the background); `pre_block` waits for the moderation call and rejects.
 * Host failures after an API failure are governed by FAIL_MODE.
 *
 * The host already cut the request down to the current turn's user text
 * blocks; this handler never sees system prompts, earlier turns or tool
 * results. Logs carry the verdict, category and a 12-char hash prefix only.
 */

const MAX_LABEL_PART_CHARS = 40;

/** Keep operator-provided category names printable and short enough for the host label (64 chars). */
export function sanitizeLabelPart(value: string): string {
  const cleaned = value.replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '');
  return truncateCodePoints(cleaned, MAX_LABEL_PART_CHARS) || 'unknown';
}

export interface AuditRuntime {
  readonly moderate: (input: string) => Promise<ModerationOutcome>;
  readonly cache: VerdictCache;
  readonly blacklist: HashBlacklist;
  readonly observeQueue: ObserveQueue;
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
    'plugin-security-audit: request matched the audit rules',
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

function cleanDecision(
  config: AuditConfig,
  logger: PluginLogger,
  event: RequestAuditEvent,
  hashPrefix: string,
  source: string,
): RequestAuditDecision {
  if (logger.debug !== undefined) {
    logger.debug(
      {
        verdict: 'clean',
        source,
        hash_prefix: hashPrefix,
        mode: config.mode,
        request_id: event.reqId,
      },
      'plugin-security-audit: request is clean',
    );
  }
  return { action: 'allow', label: 'clean' };
}

function moderationFailureDecision(
  config: AuditConfig,
  logger: PluginLogger,
  event: RequestAuditEvent,
  hashPrefix: string,
  outcome: Extract<ModerationOutcome, { kind: 'error' }>,
): RequestAuditDecision {
  const reject = config.failMode === 'closed';
  logger.warn(
    {
      verdict: 'error',
      source: 'moderation',
      reason: outcome.reason,
      status: outcome.status,
      hash_prefix: hashPrefix,
      mode: config.mode,
      action: reject ? 'reject' : 'allow',
      request_id: event.reqId,
    },
    'plugin-security-audit: moderation check failed',
  );
  if (reject) {
    return {
      action: 'reject',
      status: config.rejectStatus,
      message: config.rejectMessage,
      label: `error:${outcome.reason}`,
    };
  }
  return { action: 'allow', label: `error:${outcome.reason}` };
}

export function createRequestAuditHandler(
  config: AuditConfig,
  keywords: KeywordSet,
  logger: PluginLogger,
  runtime?: AuditRuntime,
): RequestAuditHook {
  return async (event: RequestAuditEvent): Promise<RequestAuditDecision> => {
    const model = event.upstreamModel;
    if (model === undefined || !config.models.has(model)) {
      if (logger.debug !== undefined) {
        logger.debug(
          {
            verdict: 'skip',
            reason: 'model_out_of_scope',
            upstream_model: model ?? 'unknown',
            request_id: event.reqId,
          },
          'plugin-security-audit: model not in scope, skipping audit',
        );
      }
      return { action: 'allow', label: 'skip:model' };
    }

    const text = localRuleText(event.lastUserTextBlocks);
    if (text === '') {
      if (logger.debug !== undefined) {
        logger.debug(
          { verdict: 'skip', reason: 'no_text', request_id: event.reqId },
          'plugin-security-audit: no user text to audit',
        );
      }
      return { action: 'allow', label: 'skip:empty' };
    }

    const hash = auditHash(event.lastUserTextBlocks, config.maxTextChars);
    const hashPrefix = hash.slice(0, 12);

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

    if (config.keywordMode === 'keyword_only') {
      return cleanDecision(config, logger, event, hashPrefix, 'local');
    }

    if (runtime === undefined) {
      logger.warn(
        { verdict: 'skip', reason: 'audit_runtime_missing', hash_prefix: hashPrefix },
        'plugin-security-audit: moderation runtime is not configured, allowing the request',
      );
      return { action: 'allow', label: 'error:runtime_missing' };
    }

    if (config.hashBlacklist && runtime.blacklist.has(hashPrefix)) {
      const category = runtime.blacklist.category(hashPrefix) ?? 'blacklist';
      return hitDecision(config, logger, event, hashPrefix, 'blacklist', category);
    }

    const cached = runtime.cache.get(hash);
    if (cached !== undefined) {
      if (cached.hit) {
        const category = cached.category ?? 'moderation';
        return hitDecision(config, logger, event, hashPrefix, 'cache', category);
      }
      return cleanDecision(config, logger, event, hashPrefix, 'cache');
    }

    const hasThreshold = Object.values(config.thresholds).some((threshold) => threshold > 0);
    if (!hasThreshold) {
      return cleanDecision(config, logger, event, hashPrefix, 'no_thresholds');
    }

    const input = truncateCodePoints(text, config.maxTextChars);

    if (config.mode === 'observe') {
      const enqueued = runtime.observeQueue.enqueue(async () => {
        const outcome = await runtime.moderate(input);
        if (outcome.kind === 'error') {
          logger.warn(
            {
              verdict: 'error',
              source: 'moderation',
              reason: outcome.reason,
              status: outcome.status,
              hash_prefix: hashPrefix,
              mode: 'observe',
              action: 'allow',
              request_id: event.reqId,
            },
            'plugin-security-audit: moderation check failed in observe mode',
          );
          return;
        }
        if (outcome.hit) {
          const category = outcome.category ?? 'moderation';
          runtime.cache.set(hash, { hit: true, category });
          if (config.hashBlacklist) runtime.blacklist.add(hashPrefix, category);
          logger.info(
            {
              verdict: 'hit',
              source: 'moderation',
              category: sanitizeLabelPart(category),
              hash_prefix: hashPrefix,
              mode: 'observe',
              action: 'observe',
              request_id: event.reqId,
            },
            'plugin-security-audit: moderation flagged the request in observe mode',
          );
          return;
        }
        runtime.cache.set(hash, { hit: false });
        if (logger.debug !== undefined) {
          logger.debug(
            {
              verdict: 'clean',
              source: 'moderation',
              hash_prefix: hashPrefix,
              mode: 'observe',
              request_id: event.reqId,
            },
            'plugin-security-audit: moderation found nothing in observe mode',
          );
        }
      });
      if (!enqueued) {
        logger.warn(
          {
            verdict: 'skip',
            reason: 'queue_full',
            source: 'moderation',
            hash_prefix: hashPrefix,
            request_id: event.reqId,
          },
          'plugin-security-audit: observe queue is full, skipping the moderation check',
        );
        return { action: 'allow', label: 'skip:queue_full' };
      }
      if (logger.debug !== undefined) {
        logger.debug(
          {
            verdict: 'queued',
            source: 'moderation',
            hash_prefix: hashPrefix,
            request_id: event.reqId,
          },
          'plugin-security-audit: queued a background moderation check',
        );
      }
      return { action: 'allow', label: 'observe:queued' };
    }

    const outcome = await runtime.moderate(input);
    if (outcome.kind === 'ok') {
      if (outcome.hit) {
        const category = outcome.category ?? 'moderation';
        runtime.cache.set(hash, { hit: true, category });
        if (config.hashBlacklist) runtime.blacklist.add(hashPrefix, category);
        return hitDecision(config, logger, event, hashPrefix, 'moderation', category);
      }
      runtime.cache.set(hash, { hit: false });
      return cleanDecision(config, logger, event, hashPrefix, 'moderation');
    }
    return moderationFailureDecision(config, logger, event, hashPrefix, outcome);
  };
}
