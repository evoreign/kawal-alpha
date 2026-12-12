import { isDocPath, splitDiff } from '@kawal/review-input';
import type { ReviewChunk } from '@kawal/review-input';

import { isTestPath } from './depth.ts';
import type { DepthVerdict } from './depth.ts';

/** With fewer recorded pull requests than this, a repository's p75 means little: the depth gate decides. */
export const SIZE_MIN_HISTORY = 20;

/**
 * The size of a change: added plus removed lines in code files, not counting documentation or tests.
 * Read from the review input's diffs, so files left out of the review do not count. Pure.
 */
export function codeLinesChanged(chunks: readonly ReviewChunk[]): number {
  let lines = 0;
  for (const chunk of chunks) {
    for (const section of splitDiff(chunk.diff)) {
      if (isDocPath(section.path) || isTestPath(section.path)) {
        continue;
      }
      // File headers (`--- a/x`, `+++ b/x`) come before the first hunk; after it, every +/- line counts.
      let inHunk = false;
      for (const line of section.text.split('\n')) {
        if (line.startsWith('@@')) {
          inHunk = true;
        } else if (inHunk && (line.startsWith('+') || line.startsWith('-'))) {
          lines += 1;
        }
      }
    }
  }
  return lines;
}

/** The 75th percentile by nearest rank; undefined for no values. Order of the input does not matter. */
export function p75(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil(0.75 * sorted.length) - 1];
}

export interface SizeVerdict {
  /** Whether the extra pass runs by this gate. */
  readonly run: boolean;
  /** `docs_tests_only`: no code lines; `few_history`: the depth gate decided; `size` / `risk`: why it ran; `small`: neither. */
  readonly reason: 'docs_tests_only' | 'few_history' | 'size' | 'risk' | 'small';
  readonly lines: number;
  readonly p75?: number;
  readonly history: number;
}

/**
 * The per-repository size gate (FR-DEC-13): the extra pass runs when the change is bigger than the
 * repository's p75, or the depth gate's strong risk signal holds. A change with no code lines
 * never triggers it. With fewer than `SIZE_MIN_HISTORY` recorded pull requests the depth gate's
 * verdict stands. `history` is the sizes of the repository's other pull requests. Pure.
 */
export function sizeGate(
  lines: number,
  history: readonly number[],
  depth: DepthVerdict,
): SizeVerdict {
  const p = p75(history);
  const base = { lines, history: history.length, ...(p === undefined ? {} : { p75: p }) };
  if (lines === 0) {
    return { ...base, run: false, reason: 'docs_tests_only' };
  }
  if (history.length < SIZE_MIN_HISTORY || p === undefined) {
    return { ...base, run: depth.run, reason: 'few_history' };
  }
  if (lines > p) {
    return { ...base, run: true, reason: 'size' };
  }
  if (depth.signals.includes('risk')) {
    return { ...base, run: true, reason: 'risk' };
  }
  return { ...base, run: false, reason: 'small' };
}
