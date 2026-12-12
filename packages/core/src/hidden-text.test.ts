import { describe, expect, it } from 'vitest';

import { stripHiddenChars } from './hidden-text.ts';

/** Characters built from code points, so this file holds no invisible character itself. */
const chars = (...codes: number[]): string => String.fromCodePoint(...codes);

describe('SEC-04: hidden characters are stripped and counted', () => {
  it('removes bidi controls, zero-width characters, tag characters and controls', () => {
    const text = `a${chars(0x202e)}b${chars(0x200b)}c${chars(0x2066, 0xe0041, 0xe0042)}d${chars(7)}e`;
    const result = stripHiddenChars(text);
    expect(result.text).toBe('abcde');
    expect(result.removed).toEqual([
      { kind: 'bidi', count: 2 },
      { kind: 'zero_width', count: 1 },
      { kind: 'tag', count: 2 },
      { kind: 'control', count: 1 },
    ]);
  });

  it('leaves ordinary text, other scripts, emoji, tabs and newlines alone', () => {
    const text = 'Привет, 世界 مرحبا 🙂 👍🏽\ttab\nline\r\n';
    expect(stripHiddenChars(text)).toEqual({ text, removed: [] });
  });

  it('SEC-04: also removes variation selectors, the soft hyphen and Hangul fillers', () => {
    const text = `a${chars(0xfe0f)}b${chars(0xe0100, 0xe01ef)}c${chars(0x00ad)}d${chars(0x115f, 0x1160, 0x3164, 0xffa0)}e`;
    const result = stripHiddenChars(text);
    expect(result.text).toBe('abcde');
    expect(result.removed).toEqual([{ kind: 'zero_width', count: 8 }]);
  });
});
