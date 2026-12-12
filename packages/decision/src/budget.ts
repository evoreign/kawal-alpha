import { sha256Hex } from '@kawal/core';

/** Spend limits (FR-AI-06). A repository may lower them; only an organization admin may raise them. */
export interface Caps {
  /** USD, across all pushes of one pull request. */
  readonly perPullRequestUsd: number;
  /** USD, across all pull requests of one organization in a calendar month. */
  readonly perMonthUsd: number;
}

/** Proposed defaults (ADR-016, to be confirmed by the owner): about five times the measured cost. */
export const DEFAULT_CAPS: Caps = { perPullRequestUsd: 0.1, perMonthUsd: 5 };

export interface Spent {
  readonly pullRequestUsd: number;
  readonly monthUsd: number;
}

export interface Price {
  /** USD per input token. */
  readonly inputPerToken: number;
  /** USD per output token. */
  readonly outputPerToken: number;
}

export type Admission =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'pull_request_budget' | 'month_budget' };

/** Characters per token, assumed low so the estimate errs high: code and JSON tokenise densely. */
const CHARS_PER_TOKEN = 3;

/** An upper estimate of one call's cost, from its prompt size and the largest reply allowed. */
export function estimateCostUsd(promptChars: number, maxReplyTokens: number, price: Price): number {
  return (
    Math.ceil(promptChars / CHARS_PER_TOKEN) * price.inputPerToken +
    maxReplyTokens * price.outputPerToken
  );
}

/**
 * Decides before a call whether it may go ahead (FR-AI-06): the estimate plus what is already spent
 * must stay within both caps. A refusal ends the lane for this pull request with a reason for the
 * status line; the static result stands.
 */
export function admit(spent: Spent, caps: Caps, plannedUsd: number): Admission {
  if (spent.pullRequestUsd + plannedUsd > caps.perPullRequestUsd) {
    return { ok: false, reason: 'pull_request_budget' };
  }
  if (spent.monthUsd + plannedUsd > caps.perMonthUsd) {
    return { ok: false, reason: 'month_budget' };
  }
  return { ok: true };
}

/**
 * The cache key of an answer: the same prompt bytes, asked of the same pinned model version with
 * the same template set, gives the same cached answer, so an unchanged chunk is not asked again.
 */
export function cacheKey(promptHash: string, modelVersion: string, templateSet: string): string {
  return sha256Hex(`${templateSet}\n${modelVersion}\n${promptHash}`);
}
