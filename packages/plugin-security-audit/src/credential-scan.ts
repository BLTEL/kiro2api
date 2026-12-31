/**
 * Credential scan: flag text that contains a credential **value**, not text
 * that merely mentions a credential field name.
 *
 * Three layers, scored as four indicators:
 *   - value layer: a token that looks like a value (`looksLikeValue`) and/or a
 *     known credential format (`sk-…`, `ghp_…`, `AKIA…`, JWT, PEM, Bearer…);
 *   - binding layer: the value is directly bound to a credential word
 *     (`password=…`, `密码：…`, `token is …`, `Authorization: Bearer …`);
 *   - corroboration layer: a credential word appears near the value.
 *
 * A candidate must pass the value layer (generic value shape or known format)
 * before the other indicators count, so `apiKey: string` and
 * `api_key = process.env.API_KEY` never match. A hit needs at least
 * `CREDENTIAL_SCAN_MIN_INDICATORS` indicators (2 by default, 2–4 allowed).
 *
 * The scan runs on the full text with newlines preserved and returns only
 * whether (and how strongly) it matched — never the token itself.
 */

export interface CredentialScanResult {
  readonly hit: boolean;
  /** Highest indicator count seen; for tests and diagnostics only. */
  readonly indicators: number;
}

const CREDENTIAL_WORD_SOURCE = [
  'private[\\s_-]?key',
  'client[\\s_-]?secret',
  'secret[\\s_-]?key',
  'access[\\s_-]?key(?:[\\s_-]?id)?',
  'access[\\s_-]?token',
  'refresh[\\s_-]?token',
  'auth[\\s_-]?token',
  'api[\\s_-]?key',
  'apikey',
  'authorization',
  'bearer',
  'passphrase',
  'credential',
  'password',
  'passwd',
  'pwd',
  'token',
  'secret',
  '密码',
  '口令',
  '密钥',
  '私钥',
  '令牌',
  '凭据',
  '授权码',
].join('|');

const CREDENTIAL_WORD_TEST = new RegExp(
  `(?<![A-Za-z0-9_])(?:${CREDENTIAL_WORD_SOURCE})(?![A-Za-z0-9_])`,
  'i',
);
const CREDENTIAL_WORD_FULL = new RegExp(`^(?:${CREDENTIAL_WORD_SOURCE})$`, 'i');
/** Credential word(s) immediately before a value, with an optional `is` / `是` / `:` / `=`. */
const BINDING_BEFORE_VALUE = new RegExp(
  `(?<![A-Za-z0-9_])(?:${CREDENTIAL_WORD_SOURCE})\\s*(?:(?:is|are|was|were|be|为|是)\\s*)?[:：=]?\\s*["'\`]?\\s*$`,
  'i',
);

const KNOWN_FORMAT_PATTERNS: readonly RegExp[] = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
];

const GENERIC_TOKEN_SOURCE = '[A-Za-z0-9_.~+/-]{6,}';
const MAX_TOKEN_LENGTH = 4096;
const NEAR_WINDOW = 80;

interface Candidate {
  readonly start: number;
  readonly end: number;
  readonly token: string;
  readonly format: boolean;
}

function isObviousPlaceholder(token: string): boolean {
  if (/(.)\1{5,}/u.test(token)) return true;
  if (/(?:example|placeholder|changeme|dummy|redacted)/i.test(token)) return true;
  if (/(?:^|[_\-.])your(?:[_\-. ]|$)/i.test(token)) return true;
  if (/^x+$/i.test(token)) return true;
  return false;
}

/** Code references / constants / template variables: not a literal secret value. */
function isReferenceToken(token: string): boolean {
  if (/[$%{}<>()[\]`]/.test(token)) return true;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(token)) return true;
  if (/^[A-Z][A-Z_]+$/.test(token)) return true;
  if (/^(?:https?|ftp):\/\//i.test(token)) return true;
  if (token.startsWith('/') || token.startsWith('./') || token.startsWith('../')) return true;
  // Plain camelCase / PascalCase identifiers (getToken, ApiKey) are code, not values.
  if (/^[a-z]+(?:[A-Z][a-z0-9]*)+$/.test(token)) return true;
  if (/^[A-Z][a-z]+(?:[A-Z][a-z0-9]*)+$/.test(token)) return true;
  return false;
}

function looksLikeValue(token: string): boolean {
  if (token.length < 6) return false;
  let lower = false;
  let upper = false;
  let digit = false;
  let symbol = false;
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    if (code >= 97 && code <= 122) lower = true;
    else if (code >= 65 && code <= 90) upper = true;
    else if (code >= 48 && code <= 57) digit = true;
    else symbol = true;
  }
  const letterClasses = (lower ? 1 : 0) + (upper ? 1 : 0);
  // Mixed-case with a digit/symbol (A1b2C3), letters + digits (hunter2), numeric-only.
  if (letterClasses >= 2 && (digit || symbol)) return true;
  if (letterClasses >= 1 && digit) return true;
  // Long random-looking letter runs (passphrases); plain English words are not enough.
  if (token.length >= 24) {
    const unique = new Set(token).size;
    if (unique >= 12) return true;
  }
  return false;
}

/** Drop sentence punctuation around a token; a trailing "." is not part of the value. */
function trimTokenPunctuation(token: string): string {
  return token.replace(/^[.\-+~]+/, '').replace(/[.\-+~]+$/, '');
}

function hasCredentialWordNear(text: string, start: number, end: number): boolean {
  const window = text.slice(
    Math.max(0, start - NEAR_WINDOW),
    Math.min(text.length, end + NEAR_WINDOW),
  );
  return CREDENTIAL_WORD_TEST.test(window);
}

function isDirectlyBound(text: string, start: number): boolean {
  const prefix = text.slice(Math.max(0, start - NEAR_WINDOW), start);
  return BINDING_BEFORE_VALUE.test(prefix);
}

function findKnownFormats(text: string): Candidate[] {
  const candidates: Candidate[] = [];
  for (const pattern of KNOWN_FORMAT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const token = match[0];
      const start = match.index ?? 0;
      if (isObviousPlaceholder(token)) continue;
      candidates.push({ start, end: start + token.length, token, format: true });
    }
  }
  candidates.sort((a, b) => a.start - b.start);
  return candidates;
}

export function scanCredentials(text: string, minIndicators: number): CredentialScanResult {
  const known = findKnownFormats(text);
  let best = 0;

  const evaluate = (candidate: Candidate): number => {
    const valueLike = looksLikeValue(candidate.token);
    const bound = isDirectlyBound(text, candidate.start);
    // Pure digits are not a value signal by themselves ("token budget is 200000"
    // must not match). They only count when directly bound to the credential
    // word ("password: 123456").
    if (!candidate.format && !valueLike && !(bound && /^\d{6,}$/.test(candidate.token))) {
      return 0;
    }
    let indicators = 0;
    if (candidate.format) indicators++;
    if (valueLike) indicators++;
    if (bound) indicators++;
    if (hasCredentialWordNear(text, candidate.start, candidate.end)) indicators++;
    return indicators;
  };

  for (const candidate of known) {
    const indicators = evaluate(candidate);
    if (indicators > best) best = indicators;
    if (indicators >= minIndicators) return { hit: true, indicators };
  }

  // Without any credential word a generic token scores at most 1 (value
  // shape) — below the minimum of 2 — so the token walk can be skipped.
  if (!CREDENTIAL_WORD_TEST.test(text)) return { hit: false, indicators: best };

  for (const match of text.matchAll(new RegExp(GENERIC_TOKEN_SOURCE, 'g'))) {
    const raw = match[0];
    if (raw.length > MAX_TOKEN_LENGTH) continue;
    const token = trimTokenPunctuation(raw);
    if (token === '') continue;
    const leading = raw.length - raw.replace(/^[.\-+~]+/, '').length;
    const start = (match.index ?? 0) + leading;
    const end = start + token.length;
    if (isObviousPlaceholder(token) || isReferenceToken(token)) continue;
    if (CREDENTIAL_WORD_FULL.test(token)) continue;
    if (known.some((candidate) => start < candidate.end && end > candidate.start)) continue;
    const indicators = evaluate({ start, end, token, format: false });
    if (indicators > best) best = indicators;
    if (indicators >= minIndicators) return { hit: true, indicators };
  }
  return { hit: false, indicators: best };
}
