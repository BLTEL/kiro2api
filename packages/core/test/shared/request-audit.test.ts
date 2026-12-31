/**
 * `currentTurnUserTextBlocks`: the user text the converter sends upstream as this turn's
 * current message (issue #5 子项 1 review). `convertRequest` folds `role:"system"` messages
 * into the adjacent user message, then sends the whole run of user messages after the last
 * assistant as one currentMessage, so auditing only the last user message can be bypassed.
 */

import { describe, expect, it } from 'vitest';
import { currentTurnUserTextBlocks } from '../../src/shared/request-audit.js';

describe('currentTurnUserTextBlocks', () => {
  it('takes every user message after the last assistant, in order', () => {
    expect(
      currentTurnUserTextBlocks([
        { role: 'user', content: 'old turn' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'forbidden content' },
        { role: 'user', content: [{ type: 'text', text: 'harmless' }] },
      ]),
    ).toEqual(['forbidden content', 'harmless']);
  });

  it('a whole conversation without assistant turns is one current turn', () => {
    expect(
      currentTurnUserTextBlocks([
        { role: 'user', content: 'a' },
        { role: 'user', content: 'b' },
      ]),
    ).toEqual(['a', 'b']);
  });

  it('system messages do not end the run (the converter folds them into it) and their text is left out', () => {
    expect(
      currentTurnUserTextBlocks([
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'forbidden content' },
        { role: 'system', content: 'mid-thread instruction' },
        { role: 'user', content: 'harmless' },
      ]),
    ).toEqual(['forbidden content', 'harmless']);
  });

  it('a request ending in assistant content (prefill / continuation) audits the user run before it', () => {
    expect(
      currentTurnUserTextBlocks([
        { role: 'user', content: 'old turn' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'forbidden content' },
        { role: 'user', content: 'harmless' },
        { role: 'assistant', content: 'Sure, here is' },
      ]),
    ).toEqual(['forbidden content', 'harmless']);
  });

  it('tool results, images and non-text blocks are skipped; an all-tool-result turn is empty', () => {
    expect(
      currentTurnUserTextBlocks([
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'output' }] },
      ]),
    ).toEqual([]);
    expect(
      currentTurnUserTextBlocks([
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } },
            { type: 'text', text: 'look' },
            null,
            'stray',
          ],
        },
      ]),
    ).toEqual(['look']);
    expect(currentTurnUserTextBlocks([])).toEqual([]);
  });
});
