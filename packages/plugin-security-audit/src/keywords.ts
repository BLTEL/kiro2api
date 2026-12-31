import fs from 'node:fs';
import type { PluginLogger } from '@kiro2claude/plugin-api';
import { codePointLength, foldKeywordText } from './text.js';

/**
 * Local keyword list + Aho-Corasick matcher.
 *
 * The file (KEYWORDS_FILE) is either a JSON object mapping category name →
 * string array, or plain text with one keyword per line (`#` starts a comment;
 * those entries get the category `plain`). At most 10 000 entries, each at most
 * 200 characters. Both the patterns and the scanned text are whitespace-folded
 * and lower-cased, so `API   KEY` matches `api key`.
 *
 * The matched keyword is never returned to logs / storage: callers only get
 * the category. The list itself is deployment-owned and deliberately absent
 * from this repository (a public list is a public bypass list).
 */

export const MAX_KEYWORDS = 10_000;
export const MAX_KEYWORD_CHARS = 200;
export const PLAIN_TEXT_CATEGORY = 'plain';

export interface KeywordMatch {
  readonly category: string;
}

export interface KeywordSet {
  readonly size: number;
  find(text: string): KeywordMatch | undefined;
}

interface KeywordNode {
  readonly next: Map<string, number>;
  fail: number;
  readonly outputs: string[];
}

class AhoCorasickKeywordSet implements KeywordSet {
  readonly #nodes: KeywordNode[] = [{ next: new Map(), fail: 0, outputs: [] }];
  readonly size: number;

  constructor(entries: readonly { category: string; keyword: string }[]) {
    let size = 0;
    for (const { category, keyword } of entries) {
      const folded = foldKeywordText(keyword);
      if (folded === '') continue;
      let state = 0;
      for (const ch of folded) {
        let next = this.#nodes[state].next.get(ch);
        if (next === undefined) {
          next = this.#nodes.length;
          this.#nodes.push({ next: new Map(), fail: 0, outputs: [] });
          this.#nodes[state].next.set(ch, next);
        }
        state = next;
      }
      if (!this.#nodes[state].outputs.includes(category)) {
        this.#nodes[state].outputs.push(category);
      }
      size++;
    }
    this.size = size;
    this.#buildFailureLinks();
  }

  #buildFailureLinks(): void {
    const queue: number[] = [];
    for (const child of this.#nodes[0].next.values()) {
      this.#nodes[child].fail = 0;
      queue.push(child);
    }
    let head = 0;
    while (head < queue.length) {
      const state = queue[head++];
      for (const [ch, child] of this.#nodes[state].next) {
        let fail = this.#nodes[state].fail;
        while (fail !== 0 && !this.#nodes[fail].next.has(ch)) {
          fail = this.#nodes[fail].fail;
        }
        const failChild = this.#nodes[fail].next.get(ch);
        this.#nodes[child].fail = failChild !== undefined && failChild !== child ? failChild : 0;
        const inherited = this.#nodes[this.#nodes[child].fail].outputs;
        if (inherited.length > 0) this.#nodes[child].outputs.push(...inherited);
        queue.push(child);
      }
    }
  }

  find(text: string): KeywordMatch | undefined {
    if (this.size === 0) return undefined;
    const folded = foldKeywordText(text);
    let state = 0;
    for (const ch of folded) {
      while (state !== 0 && !this.#nodes[state].next.has(ch)) {
        state = this.#nodes[state].fail;
      }
      const next = this.#nodes[state].next.get(ch);
      if (next !== undefined) state = next;
      const outputs = this.#nodes[state].outputs;
      if (outputs.length > 0) return { category: outputs[0] };
    }
    return undefined;
  }
}

export const EMPTY_KEYWORD_SET: KeywordSet = new AhoCorasickKeywordSet([]);

interface AddKeyword {
  category: string;
  keyword: string;
}

interface ParseState {
  readonly entries: AddKeyword[];
  skippedLong: number;
  skippedOverLimit: number;
}

function addKeyword(state: ParseState, category: string, rawKeyword: string): void {
  const keyword = rawKeyword.trim();
  if (keyword === '' || foldKeywordText(keyword) === '') return;
  if (state.entries.length >= MAX_KEYWORDS) {
    state.skippedOverLimit++;
    return;
  }
  if (codePointLength(keyword) > MAX_KEYWORD_CHARS) {
    state.skippedLong++;
    return;
  }
  state.entries.push({ category, keyword });
}

export function parseKeywordSource(source: string, logger: PluginLogger): KeywordSet {
  const text = source.replace(/^\uFEFF/, '');
  const state: ParseState = { entries: [], skippedLong: 0, skippedOverLimit: 0 };
  const trimmedStart = text.trimStart();

  if (trimmedStart.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      logger.warn(
        { reason: 'keyword_json_invalid' },
        'plugin-security-audit: keyword file is not valid JSON',
      );
      return EMPTY_KEYWORD_SET;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn(
        { reason: 'keyword_json_not_object' },
        'plugin-security-audit: keyword JSON must map category names to string arrays',
      );
      return EMPTY_KEYWORD_SET;
    }
    let badCategories = 0;
    for (const [category, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (category.trim() === '' || !Array.isArray(value)) {
        badCategories++;
        continue;
      }
      for (const item of value) {
        if (typeof item === 'string') addKeyword(state, category, item);
        else badCategories++;
      }
    }
    if (badCategories > 0) {
      logger.warn(
        { skipped: badCategories },
        'plugin-security-audit: keyword entries with a non-string value or category were skipped',
      );
    }
  } else {
    for (const line of text.split(/\r?\n/)) {
      const keyword = line.trim();
      if (keyword === '' || keyword.startsWith('#')) continue;
      addKeyword(state, PLAIN_TEXT_CATEGORY, keyword);
    }
  }

  if (state.skippedLong > 0) {
    logger.warn(
      { skipped: state.skippedLong, max_chars: MAX_KEYWORD_CHARS },
      'plugin-security-audit: keywords longer than the limit were skipped',
    );
  }
  if (state.skippedOverLimit > 0) {
    logger.warn(
      { skipped: state.skippedOverLimit, max_keywords: MAX_KEYWORDS },
      'plugin-security-audit: keywords beyond the list limit were ignored',
    );
  }
  return new AhoCorasickKeywordSet(state.entries);
}

export function loadKeywordsFile(filePath: string, logger: PluginLogger): KeywordSet {
  if (filePath === '') return EMPTY_KEYWORD_SET;
  let source: string;
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch {
    logger.warn(
      { file: filePath, reason: 'keyword_file_unreadable' },
      'plugin-security-audit: keyword file could not be read; local keyword check disabled',
    );
    return EMPTY_KEYWORD_SET;
  }
  return parseKeywordSource(source, logger);
}
