/**
 * Static guard: the request-audit call sits in front of every way a model request can
 * reach the upstream (issue #5 子项 1).
 *
 * Each model handler (Claude Messages, OpenAI Chat Completions, OpenAI Responses; the
 * `/api/*` mirrors reuse them) must call `auditRequest` exactly once, await it, return
 * when it rejects, and do so before the stream / non-stream split, before the request
 * is converted for the upstream, and on Messages before the hosted web_search branch.
 * A call placed after one of these lets that path skip the audit silently: every test
 * that sends a plain request still passes.
 *
 * Textual on purpose, like the other `test/static/` guards: the order of statements in
 * a handler is exactly what is being pinned.
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SRC_ROOT, stripComments } from '../helpers/static-scan.js';

const HANDLERS = [
  {
    file: 'claude/handlers.ts',
    before: [
      'hasWebSearchTool(',
      'convertRequest(',
      'handleStreamRequest(',
      'handleNonStreamRequest(',
    ],
  },
  {
    file: 'openai/handlers.ts',
    before: ['convertRequest(', 'handleOpenAiStreamRequest(', 'handleOpenAiNonStreamRequest('],
  },
  {
    file: 'openai/responses/handlers.ts',
    before: [
      'convertRequest(',
      'handleResponsesStreamRequest(',
      'handleResponsesNonStreamRequest(',
    ],
  },
] as const;

/** Problems with the audit call in one handler source; empty = fine. */
function auditPlacementProblems(source: string, before: readonly string[]): string[] {
  const code = stripComments(source);
  const problems: string[] = [];
  const calls = code.split('auditRequest(').length - 1;
  if (calls !== 1) problems.push(`expected exactly one auditRequest( call, found ${calls}`);
  const guarded = /const (\w+) = await auditRequest\([\s\S]*?\);\s*if \(\1\) \{[^}]*\breturn;\s*\}/;
  if (!guarded.test(code)) {
    problems.push('auditRequest must be awaited and followed by `if (<result>) { ...; return; }`');
  }
  const at = code.indexOf('auditRequest(');
  for (const marker of before) {
    const idx = code.indexOf(marker);
    if (idx === -1) problems.push(`marker ${marker} not found (update this guard)`);
    else if (at === -1 || at > idx) problems.push(`auditRequest must come before ${marker}`);
  }
  return problems;
}

describe('static guard: request audit runs before any upstream path', () => {
  for (const { file, before } of HANDLERS) {
    it(`${file}: audit call precedes ${before.join(', ')}`, () => {
      const source = fs.readFileSync(path.join(SRC_ROOT, file), 'utf-8');
      expect(auditPlacementProblems(source, before)).toEqual([]);
    });
  }

  it('index.ts: plugins get the bus registrar, the access-log line carries the audit field', () => {
    const code = stripComments(fs.readFileSync(path.join(SRC_ROOT, 'index.ts'), 'utf-8'));
    expect(code).toMatch(/registerHook\s*:\s*hookBus\.registrarFor\(\s*plugin\.name\s*\)/);
    const hookStart = code.indexOf("addHook('onResponse'");
    expect(hookStart).toBeGreaterThan(-1);
    expect(code.slice(hookStart, hookStart + 1200)).toMatch(/audit\s*:\s*ctx\.audit/);
  });

  it('detects regressions in synthetic samples', () => {
    const good = [
      'const rejection = await auditRequest(deps.hookBus, input);',
      'if (rejection) {',
      '  reply.status(rejection.status).send(body);',
      '  return;',
      '}',
      'if (hasWebSearchTool(payload)) return handleWebsearchRequest();',
      'if (payload.stream) handleStreamRequest(); else handleNonStreamRequest();',
    ].join('\n');
    const markers = ['hasWebSearchTool(', 'handleStreamRequest(', 'handleNonStreamRequest('];
    expect(auditPlacementProblems(good, markers)).toEqual([]);

    // audit moved below the web_search branch
    const late = [
      'if (hasWebSearchTool(payload)) return handleWebsearchRequest();',
      'const rejection = await auditRequest(deps.hookBus, input);',
      'if (rejection) {',
      '  return;',
      '}',
      'if (payload.stream) handleStreamRequest(); else handleNonStreamRequest();',
    ].join('\n');
    expect(auditPlacementProblems(late, markers)).toContain(
      'auditRequest must come before hasWebSearchTool(',
    );

    // not awaited / result ignored
    const ignored = good.replace('const rejection = await auditRequest', 'void auditRequest');
    expect(auditPlacementProblems(ignored, markers).length).toBeGreaterThan(0);

    // only a comment mentions it
    const commented = good.replace(
      /^const rejection = await auditRequest.*$/m,
      '// auditRequest(x);',
    );
    expect(auditPlacementProblems(commented, markers).length).toBeGreaterThan(0);
  });
});
