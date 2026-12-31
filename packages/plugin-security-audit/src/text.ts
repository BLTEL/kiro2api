import crypto from 'node:crypto';

/**
 * User-text handling shared by the local rules and the moderation call.
 *
 * A "system reminder" block is host/client-injected advisory text, not
 * something the user typed. It is dropped **per block**: a block starting with
 * `<system-reminder>` is discarded as a whole; an opening tag in the middle of
 * a block (or an unclosed opening tag at the start of one) never reaches into
 * the following blocks.
 */

export const REMINDER_OPEN_TAG = '<system-reminder>';

/** Drop the text blocks that start with `<system-reminder>` (leading whitespace ignored). */
export function dropReminderBlocks(blocks: readonly string[]): string[] {
  return blocks.filter((block) => !block.trimStart().startsWith(REMINDER_OPEN_TAG));
}

/** Join the surviving blocks in order. Block boundaries stay newlines. */
export function joinUserTextBlocks(blocks: readonly string[]): string {
  return blocks.filter((block) => block.length > 0).join('\n');
}

/**
 * Collapse every whitespace run to one space and trim the ends. Used for the
 * keyword list, keyword matching and the audit hash — never for the credential
 * scan, which deliberately keeps newlines.
 */
export function foldWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Whitespace-folded, lower-cased form shared by keyword patterns and the text they scan. */
export function foldKeywordText(text: string): string {
  return foldWhitespace(text).toLowerCase();
}

/** Number of Unicode code points (not UTF-16 units). */
export function codePointLength(text: string): number {
  let count = 0;
  for (const _ of text) count++;
  return count;
}

/**
 * Cut `text` to `max` code points without splitting a surrogate pair. The
 * cheap `length <= max` test skips the loop for the common case (UTF-16 length
 * is always >= the code-point count).
 */
export function truncateCodePoints(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  let count = 0;
  let index = 0;
  while (index < text.length) {
    if (count === max) return text.slice(0, index);
    const code = text.codePointAt(index) ?? 0;
    index += code > 0xffff ? 2 : 1;
    count++;
  }
  return text;
}

/** Text sent to the moderation API: reminder blocks removed, cut to `maxTextChars`. */
export function moderationInputText(blocks: readonly string[], maxTextChars: number): string {
  return truncateCodePoints(joinUserTextBlocks(dropReminderBlocks(blocks)), maxTextChars);
}

/**
 * Full text for the local rules: reminder blocks removed, no truncation, and
 * whitespace left alone so the credential scan still sees newlines.
 */
export function localRuleText(blocks: readonly string[]): string {
  return joinUserTextBlocks(dropReminderBlocks(blocks));
}

/**
 * Audit hash: reminder blocks removed, whitespace folded, then cut to
 * `maxTextChars`; SHA-256 hex. Used for the verdict cache, the blacklist and
 * the 12-char hash prefix in logs.
 */
export function auditHash(blocks: readonly string[], maxTextChars: number): string {
  const normalized = truncateCodePoints(
    foldWhitespace(joinUserTextBlocks(dropReminderBlocks(blocks))),
    maxTextChars,
  );
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}
