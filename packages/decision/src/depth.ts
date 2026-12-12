import { findRemovedChecks, isDocPath } from '@kawal/review-input';
import type { ReviewChunk, ReviewContext } from '@kawal/review-input';

/**
 * The risk score (FR-RISK-01) at or above which a change is deep enough for the extra pass by
 * itself: one blocking finding's worth (40 points), or a public, reachable route with a sink.
 */
export const DEPTH_RISK = 40;

/** Changed code files (not documentation, not tests) at or above which a change counts as multi-file. */
export const DEPTH_FILES = 3;

export type DepthSignal = 'risk' | 'removed_checks' | 'multi_file' | 'outside_callers';

export interface DepthVerdict {
  /** Whether the extra pass runs. */
  readonly run: boolean;
  /** The signals that held, in a fixed order. */
  readonly signals: readonly DepthSignal[];
  readonly risk: number;
  readonly removedChecks: number;
  readonly codeFiles: number;
  readonly outsideCallers: number;
}

/** A test file by its path alone: a test or spec folder, or a `.test.` / `.spec.` name. */
export function isTestPath(file: string): boolean {
  const lower = file.toLowerCase();
  return (
    /(^|\/)(tests?|specs?|__tests__)\//u.test(lower) || /[._-](test|spec)\.[^/]+$/u.test(lower)
  );
}

/**
 * The deterministic depth gate (FR-AI-16): whether a pull request gets the extra pass. Four
 * signals: the summed risk score of the reviewed files, checks the change removed, a change to
 * several code files, and unchanged callers of the changed functions. The pass runs when the risk
 * reaches `DEPTH_RISK`, or when the other three all hold. A small, low-risk change gets the core
 * lanes only. Pure: the same review input gives the same verdict.
 */
export function depthGate(
  chunks: readonly ReviewChunk[],
  context: ReviewContext | undefined,
): DepthVerdict {
  const files = chunks.flatMap((c) => c.files);
  const risk = files.reduce((n, f) => n + Math.max(0, f.risk), 0);
  const removedChecks = findRemovedChecks(chunks.map((c) => c.diff).join('\n')).length;
  const codeFiles = files.filter((f) => !isDocPath(f.path) && !isTestPath(f.path)).length;
  const changed = new Set(files.map((f) => f.path));
  const outsideCallers = (context?.code ?? []).filter(
    (c) => c.role === 'caller' && !changed.has(c.file),
  ).length;
  const signals: DepthSignal[] = [
    ...(risk >= DEPTH_RISK ? ['risk' as const] : []),
    ...(removedChecks > 0 ? ['removed_checks' as const] : []),
    ...(codeFiles >= DEPTH_FILES ? ['multi_file' as const] : []),
    ...(outsideCallers > 0 ? ['outside_callers' as const] : []),
  ];
  const structural = signals.filter((s) => s !== 'risk').length;
  return {
    run: signals.includes('risk') || structural === 3,
    signals,
    risk,
    removedChecks,
    codeFiles,
    outsideCallers,
  };
}
