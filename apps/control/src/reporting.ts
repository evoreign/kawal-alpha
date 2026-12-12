import { renderReview, statusLine } from '@kawal/report';
import type { ReviewStatus } from '@kawal/report';
import { compareStrings, fingerprintAliases, isKawalError } from '@kawal/core';
import type { Finding } from '@kawal/core';
import type { GitHubApp, ReviewComment } from '@kawal/github';
import type { PullRef, ServiceState } from '@kawal/state';

import {
  explanationBody,
  fixedBody,
  groupedCommentBody,
  ignoredBody,
  inlineBody,
  planReport,
  stillBlockingReply,
  summaryBody,
} from './comments.ts';
import type { ReportPlan } from './comments.ts';
import { commentableLines } from './diff.ts';
import { failedAnalyzers, plural, tooLargeFiles } from './report.ts';
import type { ScanOutcome } from './scan.ts';

/**
 * Reports a push's scan on the pull request (FR-PR-06, FR-PR-07): one review with inline comments
 * for the findings the push introduced, the comments of fixed findings marked fixed, and the
 * summary comment created or edited in place. What was reported is recorded, so the next push
 * posts only what changed.
 */
export async function reportOnPullRequest(input: {
  readonly github: GitHubApp;
  readonly state: ServiceState;
  /** May write pull request comments. */
  readonly token: string;
  readonly repo: { owner: string; name: string };
  readonly ref: PullRef;
  readonly headSha: string;
  /** The checkout, for the diff. */
  readonly dir: string;
  readonly outcome: ScanOutcome;
  readonly env: Record<string, string>;
  readonly log?: (line: string) => void;
  /** Where the AI review stands when the summary is first written (FR-RPT-04); default: off. */
  readonly status?: ReviewStatus;
}): Promise<{
  commented: number;
  fixed: number;
  /**
   * Rewrites the summary comment with a new status line and the AI part, once the AI review has
   * finished (ADR-016). It edits the comment in place; it posts no review and no inline comment.
   * A pull request with no summary yet gets one only if there is an AI item to show.
   */
  refreshSummary: (ai: {
    readonly status: ReviewStatus;
    readonly section?: string;
    readonly items: number;
    readonly partial?: boolean;
  }) => Promise<void>;
}> {
  const { github, state, token, repo, ref, headSha, outcome } = input;
  const findings = outcome.result.findings;
  const mergeBase = outcome.result.delta?.mergeBase;
  const commentable =
    mergeBase === undefined
      ? new Map<string, [number, number][]>()
      : await commentableLines(input.dir, mergeBase, headSha, input.env);
  // I2, I3: what is recorded under an older fingerprint of a finding (version 1, or before a rename)
  // moves to its new one first, so the finding keeps its ignore and its comment.
  carryOverOlderFingerprints(state, ref, findings);
  const previous = state.openFindings(ref);
  const plan = planReport({
    findings,
    previous,
    commentable,
    ...(outcome.result.analyzers === undefined ? {} : { analyzers: outcome.result.analyzers }),
  });
  // V4: this full report's place in the summary's history. A refresh closure from an older report
  // (the AI review of an older push) finds a newer version and writes nothing.
  const version = state.nextSummaryVersion(ref);
  // Every finding of this scan, so `/kawal ignore <id>` can name any of them.
  state.setScanFindings(
    ref,
    findings.map((f) => ({
      id: f.id,
      fingerprint: f.fingerprint,
      tier: f.tier,
      explanation: explanationBody(f),
    })),
    headSha,
  );

  // The comment that speaks for each finding posted or restored in this run, for the advisories
  // grouped under it.
  const commentIds = new Map<string, number>();
  // I4: a finding that comes back has its old comment back, instead of getting a second one.
  const comeback: number[] = [];
  const toPost: (typeof plan.inline)[number][] = [];
  for (const entry of plan.inline) {
    const closed = state.closedFinding(ref, entry.fingerprint);
    if (closed?.commentId !== undefined) {
      const restored = await github
        .updateReviewComment(token, repo, closed.commentId, entry.comment.body)
        .then(() => true)
        .catch((error: unknown) => {
          if (isKawalError(error) && error.message.includes('status 404')) {
            return false; // the comment was deleted: post a new one
          }
          throw error;
        });
      if (restored) {
        state.openFinding(ref, entry.fingerprint, {
          commentId: closed.commentId,
          body: entry.comment.body,
        });
        commentIds.set(entry.fingerprint, closed.commentId);
        comeback.push(closed.commentId);
        continue;
      }
    }
    toPost.push(entry);
  }
  if (toPost.length > 0) {
    const comments = toPost.map((entry) => entry.comment);
    const reviewId = await postReview(github, token, repo, ref.pullNumber, headSha, comments);
    const posted = await github.reviewComments(token, repo, ref.pullNumber, reviewId);
    for (const { fingerprint, comment } of toPost) {
      const id = posted.find((p) => p.body.includes(`kawal:finding:${fingerprint}`))?.id;
      state.openFinding(ref, fingerprint, {
        ...(id === undefined ? {} : { commentId: id }),
        body: comment.body,
      });
      if (id !== undefined) {
        commentIds.set(fingerprint, id);
      }
    }
  }
  for (const finding of plan.summaryOnly) {
    state.openFinding(ref, finding.fingerprint, { body: inlineBody(finding) });
  }
  for (const finding of plan.grouped) {
    const owner = plan.groupedUnder.get(finding.fingerprint);
    const groupCommentId =
      owner === undefined ? undefined : (commentIds.get(owner) ?? previous.get(owner)?.commentId);
    state.openFinding(ref, finding.fingerprint, {
      ...(groupCommentId === undefined ? {} : { groupCommentId }),
      body: inlineBody(finding),
    });
  }
  // I5: comments closed as a whole, whose threads resolve. A comment that speaks for several
  // advisories is only edited, to list the ones still open, until the last of them is gone.
  const settled = await settleComments({
    github,
    state,
    token,
    repo,
    ref,
    headSha,
    leaving: [
      ...plan.fixed.map((entry) => ({ ...entry, how: 'fixed' as const })),
      ...plan.nowIgnored.map((entry) => ({ ...entry, how: 'ignored' as const })),
    ],
    baseline: plan.nowBaseline,
  });
  for (const { fingerprint } of plan.fixed) {
    state.closeFinding(ref, fingerprint, 'fixed');
  }
  for (const { fingerprint } of plan.nowIgnored) {
    state.closeFinding(ref, fingerprint, 'ignored');
  }
  // FR-APP-16: now on the base branch, so not fixed by this pull request.
  for (const fingerprint of plan.nowBaseline) {
    state.closeFinding(ref, fingerprint, 'baseline');
  }

  // Threads follow the findings, so GitHub's "unresolved conversations" stay truthful. If GitHub
  // refuses (for example, the App lacks a permission), the comments above still stand.
  try {
    await syncThreads(input, plan, previous, findings, settled, comeback);
  } catch (error) {
    input.log?.(
      `reporting: could not update review threads: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // The report is capped well below GitHub's comment limit, which the rest of the comment shares.
  const generatedAt = new Date().toISOString();
  const bodyFor = (
    status: ReviewStatus,
    section: string | undefined,
    aiItems: number | undefined,
    aiPartial = false,
  ): string => {
    const line = statusLine(status);
    const review = renderReview({
      result: outcome.result,
      label: `pull request #${String(ref.pullNumber)}`,
      generatedAt,
      status: line,
      head: headSha,
      ...(mergeBase === undefined ? {} : { base: { ref: 'the merge base', sha: mergeBase } }),
      maxChars: 50_000,
    });
    return summaryBody({
      findings,
      blocked: outcome.blocked,
      failedChecks: failedAnalyzers(outcome.result.analyzers),
      tooLarge: tooLargeFiles(outcome.result.notAnalyzed),
      changeScan: outcome.result.delta !== undefined,
      fixedThisPush: plan.fixed.length,
      headSha,
      notInline: plan.summaryOnly,
      unchecked: plan.unchecked.length,
      status: line,
      // The copy-paste report carries the AI part too, so the developer's own assistant sees it.
      review: section === undefined ? review.markdown : `${review.markdown}\n${section}`,
      ...(section === undefined ? {} : { aiSection: section }),
      ...(aiItems === undefined ? {} : { aiItems }),
      ...(aiPartial ? { aiPartial } : {}),
    });
  };
  const write = async (body: string): Promise<void> => {
    if (!state.isLatestSummary(ref, version)) {
      input.log?.(
        `reporting: not updating the summary of #${String(ref.pullNumber)}: a newer report replaced it`,
      );
      return;
    }
    const current = state.summaryComment(ref);
    const edited =
      current !== undefined && (await github.updateIssueComment(token, repo, current, body));
    if (!edited) {
      state.setSummaryComment(
        ref,
        await github.createIssueComment(token, repo, ref.pullNumber, body),
      );
    }
    state.setSummaryText(ref, body);
  };
  const refreshSummary = async (ai: {
    readonly status: ReviewStatus;
    readonly section?: string;
    /** How many items the AI review reported. */
    readonly items: number;
    /** The review stopped early: the items are only those found so far. */
    readonly partial?: boolean;
  }): Promise<void> => {
    if (state.summaryComment(ref) === undefined && ai.items === 0) {
      return;
    }
    await write(
      bodyFor(
        ai.status,
        ai.section,
        ai.section === undefined ? undefined : ai.items,
        ai.partial === true,
      ),
    );
  };
  const result = { commented: plan.inline.length, fixed: plan.fixed.length, refreshSummary };
  // No summary until there is something to say: a clean pull request gets only the check.
  if (
    state.summaryComment(ref) === undefined &&
    findings.length === 0 &&
    plan.fixed.length === 0 &&
    plan.nowIgnored.length === 0
  ) {
    return result;
  }
  await write(bodyFor(input.status ?? { state: 'ai_off' }, undefined, undefined));
  return result;
}

/**
 * Posts the review. If GitHub refuses a line (the diff it sees differs from ours), the comments
 * are posted on their files instead, so a finding is never lost over a line number.
 */
async function postReview(
  github: GitHubApp,
  token: string,
  repo: { owner: string; name: string },
  pullNumber: number,
  headSha: string,
  comments: readonly ReviewComment[],
): Promise<number> {
  const body = `Kawal found ${plural(comments.length, 'new issue')} in this push.`;
  try {
    return await github.createReview(token, repo, pullNumber, {
      commitId: headSha,
      body,
      comments,
    });
  } catch (error) {
    if (!(isKawalError(error) && error.message.includes('status 422'))) {
      throw error;
    }
    return github.createReview(token, repo, pullNumber, {
      commitId: headSha,
      body,
      comments: comments.map(({ path, body: text }) => ({ path, body: text })),
    });
  }
}

/**
 * Resolves the threads of fixed and ignored findings, and reopens the thread of a finding that
 * still blocks when someone resolved it by hand (with a reply saying why).
 */
async function syncThreads(
  input: {
    readonly github: GitHubApp;
    readonly token: string;
    readonly repo: { owner: string; name: string };
    readonly ref: PullRef;
  },
  plan: ReportPlan,
  previous: ReadonlyMap<string, { readonly commentId?: number }>,
  findings: readonly { fingerprint: string; tier: string; status?: string }[],
  /** Comments marked fixed or ignored as a whole (I5). */
  toResolve: readonly number[],
  /** Comments of findings that came back (I4): their threads open again. */
  comeback: readonly number[],
): Promise<void> {
  const { github, token, repo, ref } = input;
  // D3: only what blocks this pull request (new and `block`) gets its hand-resolved thread reopened.
  // Inline comments exist only for new findings anyway; this keeps it so if that ever changes.
  const blocking = new Set(
    findings
      .filter((f) => f.tier === 'block' && (f.status ?? 'new') === 'new')
      .map((f) => f.fingerprint),
  );
  const toReopen = plan.stillOpen.flatMap((fingerprint) => {
    const commentId = previous.get(fingerprint)?.commentId;
    return commentId !== undefined && blocking.has(fingerprint) ? [commentId] : [];
  });
  if (toResolve.length === 0 && toReopen.length === 0 && comeback.length === 0) {
    return;
  }
  const threads = new Map(
    (await github.reviewThreads(token, repo, ref.pullNumber)).map((t) => [t.firstCommentId, t]),
  );
  for (const commentId of toResolve) {
    const thread = threads.get(commentId);
    if (thread !== undefined && !thread.resolved) {
      await github.setThreadResolved(token, thread.id, true);
    }
  }
  for (const commentId of comeback) {
    const thread = threads.get(commentId);
    if (thread?.resolved === true) {
      await github.setThreadResolved(token, thread.id, false);
    }
  }
  for (const commentId of toReopen) {
    const thread = threads.get(commentId);
    if (thread?.resolved === true) {
      await github.setThreadResolved(token, thread.id, false);
      await github.replyToReviewComment(
        token,
        repo,
        ref.pullNumber,
        commentId,
        stillBlockingReply(),
      );
    }
  }
}

/**
 * I2, I3: for each finding that stands for an older fingerprint (its version-1 fingerprint, or the
 * one it had before its file was renamed), moves what is recorded under that fingerprint to the
 * finding's own: the ignore, the pull request's comment, and its scan finding. Findings that share
 * an older fingerprint (the same package in two lockfiles) each get a copy of the ignore; the
 * comment goes to the first of them, by file.
 */
function carryOverOlderFingerprints(
  state: ServiceState,
  ref: PullRef,
  findings: readonly Finding[],
): void {
  const found = new Map<string, Finding[]>();
  for (const finding of findings) {
    for (const alias of fingerprintAliases(finding)) {
      found.set(alias, [...(found.get(alias) ?? []), finding]);
    }
  }
  state.carryOver(
    ref,
    [...found].map(([from, group]) => ({
      from,
      to: group
        .toSorted(
          (a, b) =>
            compareStrings(a.location.file, b.location.file) ||
            compareStrings(a.fingerprint, b.fingerprint),
        )
        .map((finding) => finding.fingerprint),
    })),
  );
}

/** The advisory a reported comment names, from its details line (`rule GHSA-...`). */
function advisoryOf(body: string, fingerprint: string): string {
  return /· rule ([^\s·]+)/.exec(body)?.[1] ?? fingerprint.slice(0, 8);
}

/**
 * Marks the comments of findings that were fixed or ignored (FR-PR-06). A comment that speaks for
 * several advisories (I5) is marked only when none is left open; until then it is edited to list
 * which advisories remain. Returns the comments marked as a whole, whose threads should resolve.
 */
async function settleComments(input: {
  readonly github: GitHubApp;
  readonly state: ServiceState;
  readonly token: string;
  readonly repo: { owner: string; name: string };
  readonly ref: PullRef;
  readonly headSha: string;
  readonly leaving: readonly {
    readonly fingerprint: string;
    readonly reported: { readonly commentId?: number; readonly groupCommentId?: number };
    readonly how: 'fixed' | 'ignored';
  }[];
  /** Findings that leave quietly (now on the base branch): they count as closed, nothing is edited. */
  readonly baseline: readonly string[];
}): Promise<number[]> {
  const { github, state, token, repo, ref } = input;
  const gone = new Set([...input.leaving.map((entry) => entry.fingerprint), ...input.baseline]);
  const marked: number[] = [];
  const done = new Set<number>();
  const edit = (commentId: number, body: string): Promise<void> =>
    github.updateReviewComment(token, repo, commentId, body).catch((error: unknown) => {
      // A comment someone deleted can't be marked; the finding is closed all the same.
      if (!(isKawalError(error) && error.message.includes('status 404'))) {
        throw error;
      }
    });
  const commentOf = (entry: (typeof input.leaving)[number]): number | undefined =>
    entry.reported.commentId ?? entry.reported.groupCommentId;
  for (const entry of input.leaving) {
    const commentId = commentOf(entry);
    if (commentId === undefined || done.has(commentId)) {
      continue;
    }
    done.add(commentId);
    const group = state.commentGroup(ref, commentId);
    const owner = group.find((member) => member.owner);
    if (owner === undefined) {
      continue;
    }
    const open = group.filter((member) => member.open && !gone.has(member.fingerprint));
    const label = (member: { body: string; fingerprint: string }): string =>
      advisoryOf(member.body, member.fingerprint);
    const closed = group.filter((member) => !open.includes(member));
    if (open.length > 0) {
      const body = groupedCommentBody(owner.body, open.map(label), closed.map(label));
      if (body !== owner.body) {
        await edit(commentId, body);
        state.setFindingBody(ref, owner.fingerprint, body);
      }
      continue;
    }
    const base =
      group.length > 1 ? groupedCommentBody(owner.body, [], closed.map(label)) : owner.body;
    const here = input.leaving.filter((other) => commentOf(other) === commentId);
    const ignoredBy = here.find((other) => other.how === 'ignored');
    const ignore =
      ignoredBy === undefined ? undefined : state.ignoreOf(ref.repositoryId, ignoredBy.fingerprint);
    if (here.some((other) => other.how === 'fixed')) {
      await edit(commentId, fixedBody(base, input.headSha));
    } else if (ignore !== undefined) {
      await edit(commentId, ignoredBody(base, ignore.author, ignore.reason));
    }
    marked.push(commentId);
  }
  return marked;
}
