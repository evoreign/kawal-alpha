/**
 * FR-AI-19: does a new AI item restate a dismissed one? All in code, no model: the same file, a
 * nearby line, and enough shared words in the claim. Item text comes from a model that read hostile
 * code, so it is only ever split into words and counted; it is never run, parsed or followed.
 */

/** A dismissed item as the state remembers it. */
export interface DismissedItem {
  readonly key: string;
  readonly file: string;
  readonly line: number;
  readonly problem: string;
}

/** A line this far (or less) from the dismissed item's line is "the same place": later pushes shift lines. */
export const NEAR_LINES = 25;
/** The share of words two claims must have in common (0 to 1) to be one concern. Tuned on real re-raises. */
export const SIMILAR_CLAIM = 0.3;

/** Words that carry no concern: they appear in almost every item. */
const STOP = new Set(
  (
    'a an the and or but of to in on at by for with from as is are was were be been it its this that ' +
    'these those so can could may might would should will not no any every each when if then than ' +
    'which who what into onto over out up down also still only even more most less such same ' +
    'there here has have had do does did so there because instead rather via per'
  ).split(' '),
);

/** Cuts the common endings so "returns" and "return" count as one word. */
function stem(word: string): string {
  return word.length > 5 ? word.replace(/(?:ing|ed|es|s)$/u, '') : word.replace(/s$/u, '');
}

/** The distinct meaningful words of a claim: lower case, letters and digits, stop words removed. */
export function claimWords(text: string): ReadonlySet<string> {
  const words = text.toLowerCase().match(/[a-z0-9]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => word.length > 2 && !STOP.has(word))
      .map(stem)
      .filter((word) => word.length > 2),
  );
}

/**
 * How alike two claims are, 0 to 1: shared words over the smaller claim's words (the overlap
 * coefficient), so a long reworded claim still matches a short one that it contains. 0 when either has
 * fewer than 3 words: too little text to say.
 */
export function claimSimilarity(a: string, b: string): number {
  const x = claimWords(a);
  const y = claimWords(b);
  const smaller = Math.min(x.size, y.size);
  if (smaller < 3) {
    return 0;
  }
  let shared = 0;
  for (const word of x) {
    if (y.has(word)) {
      shared += 1;
    }
  }
  return shared / smaller;
}

/**
 * The dismissed item a new item restates, or undefined: same file, line within `NEAR_LINES`, claim
 * similarity at least `SIMILAR_CLAIM`. The closest claim wins; ties go to the smaller key, so the
 * answer never depends on the order of the list.
 */
export function matchDismissed(
  item: { readonly file: string; readonly line: number; readonly problem: string },
  dismissed: readonly DismissedItem[],
): DismissedItem | undefined {
  let best: { item: DismissedItem; score: number } | undefined;
  for (const candidate of dismissed) {
    if (candidate.file !== item.file || Math.abs(candidate.line - item.line) > NEAR_LINES) {
      continue;
    }
    const score = claimSimilarity(item.problem, candidate.problem);
    if (score < SIMILAR_CLAIM) {
      continue;
    }
    if (
      best === undefined ||
      score > best.score ||
      (score === best.score && candidate.key < best.item.key)
    ) {
      best = { item: candidate, score };
    }
  }
  return best?.item;
}
