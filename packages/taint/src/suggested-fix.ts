import type { OpengrepResult } from '@kawal/core';

/** Most characters (bytes of UTF-8, to be exact) a suggested line may have; longer ones are dropped. */
export const MAX_SUGGESTED_FIX = 500;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * The line a rule's `fix:` would leave, for a one-line match (FR-UX-12): the text before the match
 * on its line, the fix, and the text after it. Opengrep's `extra.fix` replaces only the matched
 * range, while GitHub's suggested change replaces whole lines, so the rest of the line is put back.
 * Columns are 1-based UTF-8 byte offsets, the end exclusive (checked against Opengrep 1.30.2,
 * docs/notes/2026-12-10-suggested-fixes.md).
 *
 * Nothing is suggested (undefined) when the rule has no fix; the match spans several lines; the
 * columns don't fit the line; the fix changes nothing, is empty, or has a line break or NUL; the
 * result is over `MAX_SUGGESTED_FIX`; or it names Kawal (a comment's own markers must not be
 * forgeable from repository text). Both the line and the fix are repository text and untrusted.
 */
export function suggestedFixOf(result: OpengrepResult): string | undefined {
  const { fix, lines } = result.extra;
  const { start, end } = result;
  if (typeof fix !== 'string' || typeof lines !== 'string' || fix === '') {
    return undefined;
  }
  // Some Semgrep-family builds put a placeholder here instead of the source line; never build a
  // suggestion from it.
  if (lines.trim() === 'requires login') {
    return undefined;
  }
  if (start.line !== end.line || start.col === undefined || end.col === undefined) {
    return undefined;
  }
  const line = lines.replace(/\r?\n?$/, '');
  if (/[\r\n\0]/.test(line) || /[\r\n\0]/.test(fix)) {
    return undefined;
  }
  const bytes = encoder.encode(line);
  const from = start.col - 1;
  const to = end.col - 1;
  if (from < 0 || to <= from || to > bytes.length) {
    return undefined;
  }
  let text: string;
  try {
    text = decoder.decode(bytes.subarray(0, from)) + fix + decoder.decode(bytes.subarray(to));
  } catch {
    return undefined; // a column inside a multi-byte character
  }
  if (text === line || encoder.encode(text).length > MAX_SUGGESTED_FIX || /kawal/i.test(text)) {
    return undefined;
  }
  return text;
}
