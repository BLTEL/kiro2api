import { describe, expect, it } from 'vitest';
import {
  auditHash,
  codePointLength,
  dropReminderBlocks,
  foldWhitespace,
  localRuleText,
  moderationInputText,
  truncateCodePoints,
} from '../src/text.js';

describe('reminder block handling', () => {
  it('drops only the blocks that start with the reminder tag', () => {
    const blocks = [
      '<system-reminder>internal note</system-reminder>',
      '  <system-reminder>leading whitespace still a reminder</system-reminder>',
      'user text with <system-reminder> in the middle is kept',
      'plain user text',
    ];
    expect(dropReminderBlocks(blocks)).toEqual([
      'user text with <system-reminder> in the middle is kept',
      'plain user text',
    ]);
  });

  it('a lone opening tag drops that block only — later user blocks survive', () => {
    const blocks = ['<system-reminder>unclosed', 'forbidden keyword here'];
    expect(dropReminderBlocks(blocks)).toEqual(['forbidden keyword here']);
  });

  it('joins surviving blocks with newlines and keeps newlines for the local scan', () => {
    expect(localRuleText(['a', '<system-reminder>x</system-reminder>', 'b'])).toBe('a\nb');
  });
});

describe('whitespace folding and truncation', () => {
  it('collapses whitespace runs and trims', () => {
    expect(foldWhitespace('  a \t\n b  ')).toBe('a b');
    expect(foldWhitespace('密码   是   abc')).toBe('密码 是 abc');
  });

  it('truncates by code points without splitting a surrogate pair', () => {
    const text = 'a😀b';
    expect(codePointLength(text)).toBe(3);
    expect(truncateCodePoints(text, 2)).toBe('a😀');
    expect(truncateCodePoints(text, 10)).toBe(text);
    expect(truncateCodePoints(text, 0)).toBe('');
  });

  it('moderation input drops reminders and truncates but keeps newlines', () => {
    const blocks = ['<system-reminder>noise</system-reminder>', 'line1\nline2'];
    expect(moderationInputText(blocks, 100)).toBe('line1\nline2');
    expect(moderationInputText(blocks, 5)).toBe('line1');
  });
});

describe('auditHash', () => {
  it('is stable across whitespace differences but not case changes', () => {
    const a = auditHash(['hello   world'], 100);
    const b = auditHash(['hello\nworld'], 100);
    const c = auditHash(['Hello world'], 100);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('ignores reminder blocks and truncates after folding', () => {
    const withReminder = auditHash(['<system-reminder>internal</system-reminder>', 'abcdef'], 100);
    expect(withReminder).toBe(auditHash(['abcdef'], 100));
    expect(auditHash(['abcdef'], 3)).toBe(auditHash(['abc'], 100));
  });
});
