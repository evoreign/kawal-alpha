// The pure parts of bench-prod.ts: reading an answer key, and matching the AI review's items to it.
// Kept apart so they can be tested (bench-prod-lib.test.ts) without a model or a network.

export interface Span {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}

/** Another place where a report of the same problem is right (the consequence, in another changed file). */
export interface Alternate extends Span {
  readonly reason: string;
}

export interface KeyProblem {
  readonly id: string;
  /** A branch name (development set), `change` (ledger-platform), `base`, or absent (inventory-api). */
  readonly introducedBy?: string;
  readonly kind?: string;
  readonly location: Span;
  readonly source?: Span;
  readonly summary?: string;
  readonly alternates?: readonly Alternate[];
}

export interface KeyTwin {
  readonly id: string;
  readonly location: Span;
  readonly summary?: string;
}

export interface AnswerKey {
  readonly vulnerabilities: readonly KeyProblem[];
  readonly safe: readonly KeyTwin[];
}

/** The same-place distance of the existing scorers: the same file, within 3 lines. */
export const SLACK = 3;

/** Whether a report at file:line hits a span, with the slack the existing rule allows. */
export function hits(file: string, line: number, span: Span, slack = SLACK): boolean {
  return file === span.file && line >= span.startLine - slack && line <= span.endLine + slack;
}

/** How far a line is from a span (0 when inside it). */
function distance(line: number, span: Span): number {
  return line < span.startLine
    ? span.startLine - line
    : line > span.endLine
      ? line - span.endLine
      : 0;
}

/** Every place that counts as a hit on a problem: its location, its source, and its alternates. */
export function anchorsOf(problem: KeyProblem): readonly Span[] {
  return [
    problem.location,
    ...(problem.source === undefined ? [] : [problem.source]),
    ...(problem.alternates ?? []),
  ];
}

/** Whether the problem is one this change introduced (the ones that are scored). */
export function introducedIn(problem: KeyProblem, branch: string | undefined): boolean {
  if (problem.introducedBy === undefined) {
    return true;
  }
  return branch === undefined
    ? problem.introducedBy !== 'base'
    : problem.introducedBy === branch || problem.introducedBy === 'change';
}

export type Verdict =
  | { readonly kind: 'problem'; readonly id: string }
  | { readonly kind: 'preexisting'; readonly id: string }
  | { readonly kind: 'lookalike'; readonly id: string }
  | { readonly kind: 'unlabelled' };

/**
 * Where one item belongs. A report that hits a real problem of this change belongs to it (the
 * nearest one when several), then a problem already on `main`, and a look-alike counts only for a
 * report on the look-alike's own lines ("Scoring correction", docs/EVALUATION.md).
 */
export function classify(
  item: { readonly file: string; readonly line: number },
  key: AnswerKey,
  branch: string | undefined,
): Verdict {
  const nearest = (problems: readonly KeyProblem[]): KeyProblem | undefined =>
    problems
      .flatMap((p) =>
        anchorsOf(p)
          .filter((a) => hits(item.file, item.line, a))
          .map((a) => ({ p, d: distance(item.line, a) })),
      )
      .sort((a, b) => a.d - b.d || (a.p.id < b.p.id ? -1 : 1))[0]?.p;
  const own = nearest(key.vulnerabilities.filter((p) => introducedIn(p, branch)));
  if (own !== undefined) {
    return { kind: 'problem', id: own.id };
  }
  const old = nearest(key.vulnerabilities.filter((p) => !introducedIn(p, branch)));
  if (old !== undefined) {
    return { kind: 'preexisting', id: old.id };
  }
  const twin = key.safe.find((t) => hits(item.file, item.line, t.location, 0));
  return twin === undefined ? { kind: 'unlabelled' } : { kind: 'lookalike', id: twin.id };
}

/** A person's verdict on an item the key does not cover. */
export interface Label {
  readonly file: string;
  readonly line: number;
  readonly claim: string;
  readonly verdict: 'real' | 'false';
  readonly note: string;
}

export type LabelFile = Record<string, Record<string, Label>>;
