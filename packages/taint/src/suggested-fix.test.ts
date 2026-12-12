import { describe, expect, it } from 'vitest';

import type { OpengrepResult } from '@kawal/core';

import { MAX_SUGGESTED_FIX, suggestedFixOf } from './suggested-fix.ts';

/** A one-line match of `lines` from column `from` to `to` (1-based, end exclusive) with `fix`. */
const result = (
  lines: string,
  from: number,
  to: number,
  fix: string | undefined,
  line = 3,
  endLine = line,
): OpengrepResult => ({
  check_id: 'x.y',
  path: '/v/a.py',
  start: { line, col: from },
  end: { line: endLine, col: to },
  extra: {
    message: 'm',
    metadata: { title: 't', cwe: ['CWE-1'] },
    lines,
    ...(fix === undefined ? {} : { fix }),
  },
});

describe('FR-UX-12: suggested fixes from a rule fix', () => {
  it('puts the text before and after the match back around the fix', () => {
    // "  r = (a == NaN)  # c": the match is "(a == NaN)", columns 7 to 17.
    expect(suggestedFixOf(result('  r = (a == NaN)  # c', 7, 17, 'Number.isNaN(a)'))).toBe(
      '  r = Number.isNaN(a)  # c',
    );
  });

  it('counts columns in UTF-8 bytes, as Opengrep does', () => {
    // "é" is two bytes, so the match "x" is at byte column 6, not 5.
    expect(suggestedFixOf(result('"é" x', 6, 7, 'y'))).toBe('"é" y');
    // A column inside a character is refused.
    expect(suggestedFixOf(result('"é" x', 3, 7, 'y'))).toBeUndefined();
  });

  it('drops the line ending of the matched line', () => {
    expect(suggestedFixOf(result('a = 1\r\n', 5, 6, '2'))).toBe('a = 2');
  });

  it('suggests nothing without a fix, for a match over several lines, or for a fix that changes nothing', () => {
    expect(suggestedFixOf(result('a = 1', 5, 6, undefined))).toBeUndefined();
    expect(suggestedFixOf(result('a = 1\nb', 5, 2, '2', 3, 4))).toBeUndefined();
    expect(suggestedFixOf(result('a = 1', 5, 6, '1'))).toBeUndefined();
    expect(suggestedFixOf(result('a = 1', 5, 6, ''))).toBeUndefined();
  });

  it('drops a fix whose columns do not fit the line (the match is not within the line)', () => {
    expect(suggestedFixOf(result('a = 1', 5, 99, '2'))).toBeUndefined();
    expect(suggestedFixOf(result('a = 1', 0, 3, '2'))).toBeUndefined();
    expect(suggestedFixOf(result('a = 1', 4, 4, '2'))).toBeUndefined();
  });

  it('caps the size, and refuses line breaks, NUL, and text that names Kawal', () => {
    expect(suggestedFixOf(result('a = 1', 5, 6, 'x'.repeat(MAX_SUGGESTED_FIX)))).toBeUndefined();
    expect(suggestedFixOf(result('a = 1', 5, 6, 'x'.repeat(MAX_SUGGESTED_FIX - 4)))).toBeDefined();
    // The cap counts UTF-8 bytes: 250 two-byte characters plus "a = " is 504 bytes.
    expect(suggestedFixOf(result('a = 1', 5, 6, 'é'.repeat(250)))).toBeUndefined();
    expect(suggestedFixOf(result('a = 1', 5, 6, 'é'.repeat(248)))).toBeDefined();
    expect(suggestedFixOf(result('a = 1', 5, 6, '2\nrm -rf'))).toBeUndefined();
    expect(suggestedFixOf(result('a = 1', 5, 6, '2\0'))).toBeUndefined();
    expect(suggestedFixOf(result('a = "<sub>Kawal · bug · ID "', 5, 8, '1'))).toBeUndefined();
  });

  it('never builds a suggestion from the "requires login" placeholder line', () => {
    expect(suggestedFixOf(result('requires login', 1, 9, 'x'))).toBeUndefined();
    expect(suggestedFixOf(result('requires login\n', 1, 9, 'x'))).toBeUndefined();
  });
});
