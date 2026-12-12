import type {
  OutcomeCounts,
  OutcomeSummary,
  OutcomeTotals,
  PullOutcome,
  PullRef,
  ServiceState,
} from '@kawal/state';
import { summarizeOutcomes } from '@kawal/state';

/** What the log line is built from: numbers and the repository's name, never a finding's text. */
export interface OutcomeLineInput {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
  readonly outcome: PullOutcome;
  readonly summary: OutcomeSummary;
}

const staticCounts = (c: OutcomeCounts): string =>
  `static shown=${String(c.shown)} fixed=${String(c.fixed)} rejected=${String(c.rejected)} unresolved=${String(c.unresolved)}`;

/**
 * An AI item a later review no longer reports may be fixed, or the model may just not have repeated
 * it (runs differ), so it is `gone`, not `fixed`; only a dismissal is a firm signal (FR-APP-16).
 * When the latest review did not run (no input, or nothing to review), it reports nothing, so every
 * undismissed item counts as `gone`; that is why `gone` and `still` stay out of the 30-day number.
 */
const aiCounts = (c: OutcomeCounts): string =>
  `ai shown=${String(c.shown)} dismissed=${String(c.rejected)} gone=${String(c.fixed)} still=${String(c.unresolved)}`;

const percent = (part: number, whole: number): string =>
  whole === 0 ? 'n/a' : `${String(Math.round((part / whole) * 100))}%`;

/** Static: fixed / (fixed + rejected), from a deterministic rescan. */
const staticRate = (t: OutcomeTotals): string =>
  `static acted=${t.actedOn === undefined ? 'n/a' : `${String(Math.round(t.actedOn * 100))}%`} n=${String(t.pullRequests)}`;

/** AI: the share of shown items dismissed as not real, a lower bound on its false alarms. */
const aiRate = (t: OutcomeTotals): string =>
  `ai dismissed=${percent(t.rejected, t.shown)} of ${String(t.shown)} n=${String(t.pullRequests)}`;

/** FR-APP-16: the one log line written when a pull request closes. */
export function outcomeLine(input: OutcomeLineInput): string {
  const { outcome, summary } = input;
  return (
    `outcome: [installation ${String(input.installationId)}] ${input.owner}/${input.repo}#${String(input.pullNumber)} ` +
    `${outcome.merged ? 'merged' : 'closed'}: ${staticCounts(outcome.static)}; ${aiCounts(outcome.ai)}; ` +
    `30d: ${staticRate(summary.static)}; ${aiRate(summary.ai)}`
  );
}

/** FR-APP-16: stores the outcome of a pull request that closed, and logs it with the repository's last 30 days. */
export function recordPullOutcome(
  state: ServiceState,
  log: (line: string) => void,
  where: {
    readonly installationId: number;
    readonly repositoryId: number;
    readonly owner: string;
    readonly repo: string;
    readonly pullNumber: number;
    readonly merged: boolean;
  },
): void {
  const pr: PullRef = { repositoryId: where.repositoryId, pullNumber: where.pullNumber };
  const outcome = state.recordOutcome(where.installationId, pr, where.merged);
  const summary = summarizeOutcomes(
    state.pullOutcomes(where.installationId, where.repositoryId),
    state.now(),
  );
  log(
    outcomeLine({
      installationId: where.installationId,
      owner: where.owner,
      repo: where.repo,
      pullNumber: where.pullNumber,
      outcome,
      summary,
    }),
  );
}
