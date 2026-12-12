/**
 * FR-APP-16: what happened to the findings Kawal showed on a pull request, once it closed. Pure
 * functions: the stored records come in as parameters and the clock is injected.
 */

/** Counts for one kind of finding (static findings, or AI items) on one pull request. */
export interface OutcomeCounts {
  /** Findings that were shown on the pull request at some point. */
  readonly shown: number;
  /** Closed by a later push while the pull request was open (also true if the code was only deleted or rewritten). */
  readonly fixed: number;
  /** Ignored (checkbox, `false positive:` reply) or dismissed (`/kawal dismiss`) as not a real problem. */
  readonly rejected: number;
  /** Still open when the pull request closed. */
  readonly unresolved: number;
}

/** What one closed pull request ended with. */
export interface PullOutcome {
  readonly merged: boolean;
  readonly closedAt: number;
  readonly static: OutcomeCounts;
  readonly ai: OutcomeCounts;
}

/** A stored finding of the pull request: its fingerprint and whether it is still open. */
export interface StoredStaticFinding {
  readonly fingerprint: string;
  readonly open: boolean;
}

/** An empty count. */
export const NO_OUTCOMES: OutcomeCounts = { shown: 0, fixed: 0, rejected: 0, unresolved: 0 };

/**
 * Classifies the static findings of a pull request. `ignoredHere` holds the fingerprints with an
 * active ignore made on this pull request: such a finding is rejected, whatever its stored state
 * (an ignore that was revoked is not in the set, and the finding is open again or fixed later).
 * Otherwise a closed finding is fixed and an open one unresolved.
 */
export function classifyStaticFindings(
  findings: readonly StoredStaticFinding[],
  ignoredHere: ReadonlySet<string>,
): OutcomeCounts {
  let fixed = 0;
  let rejected = 0;
  let unresolved = 0;
  const seen = new Set<string>();
  for (const finding of findings) {
    if (seen.has(finding.fingerprint)) {
      continue;
    }
    seen.add(finding.fingerprint);
    if (ignoredHere.has(finding.fingerprint)) {
      rejected++;
    } else if (finding.open) {
      unresolved++;
    } else {
      fixed++;
    }
  }
  return { shown: seen.size, fixed, rejected, unresolved };
}

/**
 * Classifies the AI items of a pull request. `shown` is every item key a review reported on it;
 * `current` the keys the latest review reported; `dismissedHere` the keys with an active dismissal
 * made on this pull request. A dismissed item is rejected; one the latest review no longer reports
 * is fixed; one it still reports is unresolved.
 */
export function classifyAiItems(
  shown: readonly string[],
  current: ReadonlySet<string>,
  dismissedHere: ReadonlySet<string>,
): OutcomeCounts {
  const keys = new Set(shown);
  let fixed = 0;
  let rejected = 0;
  let unresolved = 0;
  for (const key of keys) {
    if (dismissedHere.has(key)) {
      rejected++;
    } else if (current.has(key)) {
      unresolved++;
    } else {
      fixed++;
    }
  }
  return { shown: keys.size, fixed, rejected, unresolved };
}

/** The window the repository summary covers. */
export const OUTCOME_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** The totals of one kind over a window. */
export interface OutcomeTotals {
  /** Pull requests that had at least one finding of this kind. */
  readonly pullRequests: number;
  /** Findings shown, over those pull requests. */
  readonly shown: number;
  readonly fixed: number;
  readonly rejected: number;
  readonly unresolved: number;
  /** fixed / (fixed + rejected), 0 to 1; undefined when nothing was fixed or rejected. */
  readonly actedOn: number | undefined;
}

/** A repository's outcomes over the last 30 days. */
export interface OutcomeSummary {
  readonly static: OutcomeTotals;
  readonly ai: OutcomeTotals;
}

function totals(counts: readonly OutcomeCounts[]): OutcomeTotals {
  let fixed = 0;
  let rejected = 0;
  let unresolved = 0;
  let pullRequests = 0;
  let shown = 0;
  for (const c of counts) {
    if (c.shown > 0) {
      pullRequests++;
    }
    shown += c.shown;
    fixed += c.fixed;
    rejected += c.rejected;
    unresolved += c.unresolved;
  }
  const acted = fixed + rejected;
  return {
    pullRequests,
    shown,
    fixed,
    rejected,
    unresolved,
    actedOn: acted === 0 ? undefined : fixed / acted,
  };
}

/** Adds up the pull requests that closed within 30 days before `now` (the clock is injected). */
export function summarizeOutcomes(outcomes: readonly PullOutcome[], now: number): OutcomeSummary {
  const recent = outcomes.filter((o) => o.closedAt > now - OUTCOME_WINDOW_MS && o.closedAt <= now);
  return { static: totals(recent.map((o) => o.static)), ai: totals(recent.map((o) => o.ai)) };
}
