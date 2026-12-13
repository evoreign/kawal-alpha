import { stripHiddenChars } from '@kawal/core';
import {
  checkItems,
  depthGate,
  dismissKey,
  memoryText,
  reviewChunk,
  reviewPass,
  selectMemory,
} from '@kawal/decision';
import type {
  AnswerCache,
  CallFailure,
  ChunkReview,
  DecisionProvider,
  FactsExtractor,
  ReviewItem,
  PromptContext,
  ReviewProvider,
  StaticFinding,
} from '@kawal/decision';
import type { CheckAnnotation, GitHubApp } from '@kawal/github';
import { renderAiSection } from '@kawal/report';
import type { ReviewStatus } from '@kawal/report';
import { addedLines, splitDiff, statedIntent } from '@kawal/review-input';
import type { ReviewChunk, ReviewInput } from '@kawal/review-input';
import type { PullRef, ServiceState } from '@kawal/state';

import {
  contextFor,
  decisionsFor,
  intentFor,
  memoryFor,
  passFor,
  templateFor,
} from './ai-config.ts';
import type { AiReviewConfig } from './ai-config.ts';
import { runDecisionShadow } from './decision-shadow.ts';
import { plural } from './report.ts';
import type { ScanOutcome } from './scan.ts';

/** The name of the second check, which is always neutral: the AI never blocks a merge (FR-AI-02). */
export const AI_CHECK_NAME = 'Kawal AI review';

export interface AiDeps {
  readonly state: ServiceState;
  readonly github: GitHubApp;
  readonly config: AiReviewConfig;
  readonly provider: ReviewProvider;
  /** The Jev decision provider, when `KAWAL_DECISIONS` is set (FR-DEC-11, shadow only). */
  readonly decisions?: DecisionProvider;
  /** Clairic docs facts for the shadow ordering (`KAWAL_DECISIONS_FACTS=on`, FR-DEC-14). */
  readonly facts?: FactsExtractor;
  readonly log: (line: string) => void;
  /** The clock (milliseconds), for the month a spend belongs to. */
  readonly now: () => number;
  /** Waits before a retry of a failed call; without it a retry follows at once. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface AiReviewRequest {
  readonly installationId: number;
  readonly repo: { readonly owner: string; readonly name: string };
  readonly ref: PullRef;
  readonly headSha: string;
  /** May write checks and read the pull request. */
  readonly token: string;
  readonly outcome: ScanOutcome;
  /** A4: true once a newer job for this pull request exists; checked before each chunk and before writing. */
  readonly isSuperseded?: () => boolean;
  /**
   * When the job was asked for (milliseconds, the state's clock). A repository purged at or after it
   * is gone, and the job writes nothing (A7). Default: when the job starts.
   */
  readonly startedAt?: number;
  /** Told how long the warm-up lanes and the other lanes took over all chunks (NFR-09). */
  readonly onTimings?: (millis: { readonly warm: number; readonly lanes: number }) => void;
}

export interface AiReviewResult {
  /** The status line for the summary comment (FR-RPT-04). */
  readonly status: ReviewStatus;
  /** The visible AI part for the summary comment; undefined when there is nothing to show there. */
  readonly section?: string;
  /** How many items the AI review reported (in the check, and in the summary when there is one). */
  readonly items: number;
  /** True when the review stopped early and the items are only those found so far. */
  readonly partial?: boolean;
  /**
   * True when the job stopped without finishing and nothing about it may be written to the summary:
   * a newer job or commit replaced it (V4), the installation is suspended or the repository purged (A7).
   */
  readonly abandoned?: boolean;
}

/**
 * What to tell the reader when the provider could not be used. A rate limit or a timeout is not a
 * dead account or a wrong key, and each asks for something different, so they are not one sentence.
 */
function describeFailure(failure: CallFailure | undefined): string {
  if (failure === undefined) {
    return 'the model provider did not answer';
  }
  switch (failure.kind) {
    case 'rate_limited':
      return 'the model provider is rate limiting requests';
    case 'out_of_credits':
      return 'the model provider account is out of credit or over its limit';
    case 'unauthorized':
      return 'the model provider rejected the key';
    case 'timeout':
      return 'the model provider took too long to answer';
    case 'unreachable':
      return 'the model provider could not be reached';
    case 'provider_error':
      return failure.status === undefined
        ? 'the model provider returned an unusable answer'
        : `the model provider had an error (${String(failure.status)})`;
  }
}

const STOP_REASON = {
  pull_request_budget: 'the spending limit for this pull request was reached',
  month_budget: 'the monthly spending limit was reached',
  provider_error: 'the model provider did not answer',
} as const;

/** The numbered text of a file in the review input, back to plain lines (it is `%4d  ` plus the line). */
const plainText = (numbered: string): string =>
  numbered
    .split('\n')
    .map((line) => line.slice(6))
    .join('\n');

/** A plain-text annotation message: one bounded line without hidden characters (GitHub shows no Markdown). */
const plainMessage = (text: string): string =>
  stripHiddenChars(text).text.replace(/\s+/gu, ' ').trim().slice(0, 500);

function annotationOf(item: ReviewItem): CheckAnnotation {
  return {
    path: item.file,
    startLine: item.line,
    endLine: item.line,
    level: 'notice',
    title:
      item.origin === 'static_llm_confirmed'
        ? `🛡️🤖 static + AI · ${item.lanes.join(' + ')} [LLM]`
        : `🤖 AI · ${item.lanes.join(' + ')} [LLM]`,
    message: plainMessage(item.problem),
    // GitHub shows this under the message: what this is, and how to check it.
    details: `A language model's suspicion, not a fact, and it never blocks a merge. Open the line, then confirm or refute it before acting. Code it is about: ${plainMessage(item.quote)}`,
  };
}

/**
 * The AI review of a pull request, run after the static result is posted (ADR-016): each chunk of
 * the review input goes to the model, one call per lane, the replies are checked mechanically, and
 * the result is reported through a second check that is always neutral. Nothing here can change the
 * Kawal check, a finding's tier or the gate (FR-AI-02). The caller treats any exception as "the AI
 * review is unavailable": the static result stands (FR-AI-03).
 *
 * The pull request is looked up before each chunk: a newer push cancels the review of the old head,
 * so no money is spent on code that is no longer the pull request.
 */
export async function runAiReview(deps: AiDeps, request: AiReviewRequest): Promise<AiReviewResult> {
  const { github } = deps;
  const { token, repo, ref, headSha } = request;
  const startedAt = request.startedAt ?? deps.now();
  const gone = abandonReason(deps, request, startedAt);
  if (gone !== undefined) {
    return { status: { state: 'ai_unavailable', reason: gone }, items: 0, abandoned: true };
  }
  const input = request.outcome.reviewInput;
  if (input === undefined) {
    // Nothing was shown, so no earlier item can still be dismissed from this pull request.
    deps.state.setAiItemKeys(ref, []);
    return {
      status: {
        state: 'ai_unavailable',
        reason:
          request.outcome.result.analyzers?.some(
            (a) => a.tool === 'gitleaks' && a.status === 'ran',
          ) === true
            ? 'the scan produced no input for it'
            : 'the secrets scan did not run, so no code was sent to the model',
      },
      items: 0,
    };
  }
  if (input.chunks.length === 0) {
    deps.state.setAiItemKeys(ref, []);
    return { status: { state: 'ai_skipped' }, items: 0 };
  }

  const checkRunId = await github.createCheckRun(token, repo, headSha, AI_CHECK_NAME, {
    status: 'in_progress',
    externalId: String(ref.pullNumber),
  });
  // L3: the check run id is kept until the check is completed, so a restart can complete it.
  deps.state.openAiCheck({
    repositoryId: ref.repositoryId,
    pullNumber: ref.pullNumber,
    headSha,
    installationId: request.installationId,
    owner: repo.owner,
    repo: repo.name,
    checkRunId,
  });
  try {
    return await reviewUnderCheck(deps, request, input, checkRunId, startedAt);
  } catch (error) {
    // An exception must not leave the AI check "in progress": it completes as unavailable, and the
    // caller logs the error (FR-AI-03). A failure to update it is not allowed to hide the error.
    await github
      .updateCheckRun(token, repo, checkRunId, {
        status: 'completed',
        conclusion: 'neutral',
        output: {
          title: '🤖 AI review unavailable',
          summary:
            'The AI review could not finish because of an internal error. The Kawal check is unaffected.',
        },
      })
      .catch(() => undefined);
    throw error;
  } finally {
    deps.state.closeAiCheck(ref, headSha);
  }
}

/** Why a job must not run or write any more because of the installation or the repository (A7). */
function abandonReason(
  deps: AiDeps,
  request: AiReviewRequest,
  startedAt: number,
): string | undefined {
  if (deps.state.isSuspended(request.installationId)) {
    return 'the installation is suspended';
  }
  const purgedAt = deps.state.purgedAt(request.ref.repositoryId);
  if (purgedAt !== undefined && purgedAt >= startedAt) {
    return 'the repository was removed';
  }
  return undefined;
}

/** The review itself, once its check run exists; it always completes that check unless it throws. */
async function reviewUnderCheck(
  deps: AiDeps,
  request: AiReviewRequest,
  input: ReviewInput,
  checkRunId: number,
  startedAt: number,
): Promise<AiReviewResult> {
  const { state, github, config, provider, log } = deps;
  const { token, repo, ref, headSha, installationId } = request;
  const month = new Date(deps.now()).toISOString().slice(0, 7);
  const cache: AnswerCache = {
    get: (key) => Promise.resolve(state.aiCacheGet(ref.repositoryId, key)),
    set: (key, text) => {
      state.aiCacheSet(ref.repositoryId, key, text);
      return Promise.resolve();
    },
  };

  const replies: ChunkReview['replies'][number][] = [];
  const millis = { warm: 0, lanes: 0 };
  let stopped: keyof typeof STOP_REASON | 'superseded' | undefined;
  let unreadable = 0;
  let failure: CallFailure | undefined;
  // True when this review is no longer the one that counts: a newer job, a push, or a closed pull request.
  const movedOn = async (): Promise<boolean> => {
    if (request.isSuperseded?.() === true) {
      return true;
    }
    const live = await github.pullRequest(token, repo, ref.pullNumber);
    return !live.open || live.headSha !== headSha;
  };
  const kinds = contextFor(config, repo);
  const common = {
    provider,
    ...(kinds.length === 0 ? {} : { context: { kinds, review: input.context } }),
    model: config.model,
    price: config.price,
    maxReplyTokens: config.maxReplyTokens,
    ...(config.reasoningTokens === undefined ? {} : { reasoningTokens: config.reasoningTokens }),
    caps: config.caps,
    cache,
    ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
    ...(request.onTimings === undefined ? {} : { now: deps.now }),
  };
  // FR-AI-17 and FR-AI-18 (v2 only, each behind its own setting): the pull request's title and body,
  // read from GitHub now, and what earlier reviews of it showed, per chunk. Both are untrusted data.
  const intent = intentFor(config, repo)
    ? await github
        .pullRequest(token, repo, ref.pullNumber)
        .then((live) =>
          live.title === undefined ? undefined : statedIntent(live.title, live.body).text,
        )
    : undefined;
  const memoryOn = memoryFor(config, repo);
  const remembered = memoryOn ? state.aiItemMemory(ref) : [];
  const reasons = memoryOn ? state.aiDismissalReasons(ref.repositoryId) : new Map<string, string>();
  // Counts only, for the log line: how many earlier items the chunks were told about (FR-AI-18).
  const memoryUsed = { open: 0, dismissed: 0 };
  const chunkContext = (chunk: ReviewChunk): { context?: PromptContext } => {
    const selected =
      remembered.length === 0 ? undefined : selectMemory(remembered, reasons, chunkFiles(chunk));
    memoryUsed.open += selected?.open.length ?? 0;
    memoryUsed.dismissed += selected?.dismissed.length ?? 0;
    const memory = selected === undefined ? '' : memoryText(selected);
    if (intent === undefined && memory === '') {
      return {};
    }
    return {
      context: {
        kinds,
        review: input.context,
        ...(intent === undefined ? {} : { intent }),
        ...(memory === '' ? {} : { memory }),
      },
    };
  };
  // Records, spend and replies of one chunk's calls; what each chunk's core lanes reported, for the rescue pass.
  const reported = new Map<number, { file: string; line: number; problem: string }[]>();
  const account = (review: ChunkReview, chunkIndex: number): void => {
    millis.warm += review.millis?.warm ?? 0;
    millis.lanes += review.millis?.lanes ?? 0;
    for (const record of review.records) {
      state.recordAiCall(
        installationId,
        ref,
        headSha,
        JSON.stringify({ ...record, chunk: chunkIndex }),
      );
      if (record.outcome === 'malformed') {
        unreadable += 1;
      }
    }
    state.addAiSpend(installationId, ref, month, review.spentUsd);
    replies.push(...review.replies);
    reported.set(chunkIndex, [
      ...(reported.get(chunkIndex) ?? []),
      ...review.replies.flatMap((r) =>
        r.items.map((i) => ({ file: i.file, line: i.line, problem: i.problem })),
      ),
    ]);
  };
  for (const chunk of input.chunks) {
    if (await movedOn()) {
      stopped = 'superseded';
      break;
    }
    const review = await reviewChunk({
      ...common,
      ...chunkContext(chunk),
      chunk,
      lanes: config.lanes,
      template: templateFor(config, repo),
      spent: state.aiSpent(installationId, ref, month),
    });
    account(review, chunk.index);
    if (review.stopped !== undefined) {
      stopped = review.stopped;
      // The provider's words go with the stop only when the provider is why it stopped.
      failure = review.stopped === 'provider_error' ? review.failure : undefined;
      break;
    }
  }

  // FR-AI-16: the extra pass, only after every chunk's core lanes ran, and only when the depth gate
  // says the change is deep enough. A pass that is refused or fails ends the passes; the core
  // lanes' review is complete, so it does not mark the review as stopped (the record keeps why).
  const pass = passFor(config, repo);
  if (stopped === undefined && pass !== 'off' && depthGate(input.chunks, input.context).run) {
    for (const chunk of input.chunks) {
      if (await movedOn()) {
        stopped = 'superseded';
        break;
      }
      const review = await reviewPass({
        ...common,
        ...chunkContext(chunk),
        chunk,
        pass,
        template: 'v2',
        reported: reported.get(chunk.index) ?? [],
        spent: state.aiSpent(installationId, ref, month),
      });
      account(review, chunk.index);
      if (review.stopped !== undefined) {
        break;
      }
    }
  }

  request.onTimings?.(millis);
  // V4: the pull request can move while the last chunk is asked. Re-check before anything is written.
  if (stopped === undefined && (await movedOn())) {
    stopped = 'superseded';
  }
  const gone = abandonReason(deps, request, startedAt);
  if (stopped === 'superseded' || gone !== undefined) {
    // Nothing is written to the state or the summary. The check is completed so it is not left running.
    await github
      .updateCheckRun(token, repo, checkRunId, {
        status: 'completed',
        conclusion: 'cancelled',
        output: {
          title: 'Superseded',
          summary:
            gone === undefined
              ? 'A newer commit was pushed, so the AI review of this one was stopped.'
              : `The AI review was stopped: ${gone}.`,
        },
      })
      .catch((error: unknown) => {
        if (gone === undefined) {
          throw error;
        }
      });
    return {
      status: { state: 'ai_unavailable', reason: gone ?? 'a newer commit was pushed' },
      items: 0,
      abandoned: true,
    };
  }

  const checked = checkItems({
    replies,
    files: filesOf(input),
    addedText: addedTextOf(input),
    changedLines: changedLinesOf(input),
    staticFindings: staticFindingsOf(request.outcome),
    // A6: dismissed items (FR-AI-13) leave before the cap, so the ones past it can be seen.
    dismissed: state.aiDismissedKeys(ref.repositoryId),
    // FR-AI-19: the dismissed items of this pull request, to match a reworded or moved one.
    dismissedItems: state.aiItemMemory(ref),
  });
  const shown = checked.items.map((item) => ({ item, key: dismissKey(item.file, item.quote) }));
  const dismissed = checked.dismissedKeys.length;
  state.setAiItemKeys(ref, [...shown.map((k) => k.key), ...checked.dismissedKeys]);
  // Kept even when the prompt memory is off: FR-AI-19 needs the dismissed items' place and claim.
  state.setAiItemMemory(
    ref,
    shown.map(({ item, key }) => ({
      key,
      file: item.file,
      line: item.line,
      quote: item.quote,
      problem: item.problem,
    })),
  );
  // FR-DEC-13, FR-DEC-11: records the size, and in shadow mode logs Jev next to the rules. In order
  // mode (FR-DEC-15) it also returns Jev's order, which only reorders the items shown: none is
  // added or removed, and no tier, status or gate changes.
  const jevOrder = await runDecisionShadow(
    {
      state,
      log,
      mode: decisionsFor(config, repo),
      ...(deps.decisions === undefined ? {} : { decisions: deps.decisions }),
      ...(deps.facts === undefined ? {} : { facts: deps.facts }),
    },
    {
      installationId,
      repo,
      ref,
      headSha,
      input,
      items: shown.map((k) => k.item),
      month,
      describe: async () => {
        const pull = await github.pullRequest(token, repo, ref.pullNumber);
        return pull.title === undefined ? undefined : { title: pull.title, body: pull.body ?? '' };
      },
    },
  );
  if (jevOrder !== undefined) {
    const reordered = applyOrder(shown, jevOrder);
    shown.splice(0, shown.length, ...reordered);
  }
  const visible = shown.map((k) => k.item);
  const section = renderAiSection({
    items: shown.map((k) => ({ ...k.item, key: k.key })),
    dismissed,
    dismissedSimilar: checked.dismissedSimilar,
    omitted: checked.omitted,
    notReviewed: input.notReviewed,
    diffOnly: input.diffOnly,
    redacted: input.redacted,
  });
  const notes = [
    ...(unreadable > 0
      ? [
          `${String(unreadable)} model reply${unreadable === 1 ? '' : ' replies'} could not be read.`,
        ]
      : []),
    ...(checked.dropped.length > 0
      ? [
          `${String(checked.dropped.length)} reported item${checked.dropped.length === 1 ? '' : 's'} dropped because the code it quoted is not in the changed files.`,
        ]
      : []),
  ];

  // A3: when every reply was unreadable the review found nothing because it read nothing, which
  // is not "nothing found".
  if (stopped === undefined && replies.length === 0 && unreadable > 0) {
    const reason = 'no model reply could be read';
    await github.updateCheckRun(token, repo, checkRunId, {
      status: 'completed',
      conclusion: 'neutral',
      output: {
        title: '🤖 AI review unavailable',
        summary: [
          `The AI review is unavailable: ${reason}. This is not a clean result: the model was asked and nothing it said could be used. The Kawal check is unaffected.`,
          ...(notes.length > 0 ? ['', ...notes] : []),
        ].join('\n'),
      },
    });
    log(
      `ai: ${repo.owner}/${repo.name}#${String(ref.pullNumber)} at ${headSha.slice(0, 12)}: ${reason}`,
    );
    return { status: { state: 'ai_unavailable', reason }, items: 0 };
  }

  // Here `stopped` is a budget or provider stop, or nothing.
  const stopReason =
    stopped === undefined
      ? undefined
      : stopped === 'provider_error'
        ? describeFailure(failure)
        : STOP_REASON[stopped];
  await github.updateCheckRun(token, repo, checkRunId, {
    status: 'completed',
    conclusion: 'neutral',
    output: {
      title:
        stopReason === undefined
          ? visible.length === 0
            ? '🤖 Nothing reported (AI, [LLM])'
            : `🤖 ${plural(visible.length, 'item')} to check (AI, [LLM])`
          : '🤖 AI review stopped early',
      summary: [
        ...(stopReason === undefined
          ? []
          : [
              `The AI review stopped early: ${stopReason}. What follows is partial.`,
              // The provider's own words stay in the server log and the call record: check output can be
              // public, and an error text may carry account details (a balance, a limit).
              '',
            ]),
        section,
        ...(notes.length > 0 ? ['', ...notes] : []),
      ].join('\n'),
      annotations: visible.filter((i) => i.inline).map(annotationOf),
    },
  });
  log(
    `ai: ${repo.owner}/${repo.name}#${String(ref.pullNumber)} at ${headSha.slice(0, 12)}: ${String(visible.length)} item(s)${memoryOn ? `, memory: ${String(remembered.length)} stored, ${String(memoryUsed.open)} open + ${String(memoryUsed.dismissed)} dismissed given` : ''}${stopReason === undefined ? '' : `, stopped: ${stopReason}${failure === undefined ? '' : ` [${failure.kind}${failure.status === undefined ? '' : ` ${String(failure.status)}`}: ${failure.message}]`}`}`,
  );
  return stopReason === undefined
    ? { status: { state: 'ai_done' }, section, items: visible.length }
    : visible.length > 0
      ? // Items found before it stopped are still shown, marked partial.
        {
          status: { state: 'ai_partial', reason: stopReason },
          section,
          items: visible.length,
          partial: true,
        }
      : { status: { state: 'ai_unavailable', reason: stopReason }, items: 0 };
}

/** A2: for each file sent as a diff only, the text of its added lines by line number. */
function addedTextOf(input: ReviewInput): Map<string, Map<number, string>> {
  const result = new Map<string, Map<number, string>>();
  const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;
  for (const chunk of input.chunks) {
    for (const section of splitDiff(chunk.diff)) {
      const lines = result.get(section.path) ?? new Map<number, string>();
      let next = 0;
      for (const line of section.text.split('\n')) {
        const start = hunk.exec(line)?.[1];
        if (start !== undefined) {
          next = Number(start);
        } else if (next > 0) {
          if (line.startsWith('+')) {
            lines.set(next, line.slice(1));
            next += 1;
          } else if (line.startsWith(' ')) {
            next += 1;
          }
        }
      }
      result.set(section.path, lines);
    }
  }
  return result;
}

/** The full text of a chunk's files, by path: where an earlier item's quote is looked for (FR-AI-18). */
function chunkFiles(chunk: ReviewChunk): Map<string, string> {
  return new Map(
    chunk.files.flatMap((f) => (f.numbered === undefined ? [] : [[f.path, plainText(f.numbered)]])),
  );
}

function filesOf(input: ReviewInput): Map<string, string> {
  const files = new Map<string, string>();
  for (const chunk of input.chunks) {
    for (const file of chunk.files) {
      if (file.numbered !== undefined) {
        files.set(file.path, plainText(file.numbered));
      }
    }
  }
  return files;
}

function changedLinesOf(input: ReviewInput): Map<string, Set<number>> {
  const lines = new Map<string, Set<number>>();
  for (const chunk of input.chunks) {
    for (const [file, added] of addedLines(chunk.diff)) {
      lines.set(file, new Set([...(lines.get(file) ?? []), ...added]));
    }
  }
  return lines;
}

function staticFindingsOf(outcome: ScanOutcome): StaticFinding[] {
  // An ignored finding is not shown as one, so it confirms nothing.
  return outcome.result.findings
    .filter((f) => f.status !== 'ignored')
    .map((f) => ({
      id: f.id,
      file: f.location.file,
      startLine: f.location.startLine,
      endLine: f.location.endLine,
    }));
}

/**
 * L3: at startup, every AI check still open belongs to a review a restart interrupted (the queue is in
 * memory). Each is completed as neutral so it does not spin forever, and its row is cleared. A check
 * that cannot be completed now keeps its row for the next start.
 */
export async function completeInterruptedAiReviews(deps: {
  readonly state: ServiceState;
  readonly github: GitHubApp;
  readonly log: (line: string) => void;
}): Promise<number> {
  let completed = 0;
  for (const open of deps.state.openAiChecks()) {
    const ref = { repositoryId: open.repositoryId, pullNumber: open.pullNumber };
    try {
      const { token } = await deps.github.installationToken(
        open.installationId,
        [open.repositoryId],
        { checks: 'write' },
      );
      await deps.github.updateCheckRun(
        token,
        { owner: open.owner, name: open.repo },
        open.checkRunId,
        {
          status: 'completed',
          conclusion: 'neutral',
          output: {
            title: 'AI review interrupted',
            summary:
              'A restart of Kawal interrupted this AI review. Comment `/kawal review` on the pull request to run it again. The Kawal check is unaffected.',
          },
        },
      );
      deps.state.closeAiCheck(ref, open.headSha);
      completed += 1;
    } catch (error) {
      deps.log(
        `ai: could not complete the interrupted AI check ${String(open.checkRunId)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return completed;
}

/**
 * `items` in `order` (1-based positions of the first `order.length` items, FR-DEC-15); items past
 * them keep their place after. An order that is not a permutation of those positions is ignored, so
 * an item can never be dropped or shown twice.
 */
export function applyOrder<T>(items: readonly T[], order: readonly number[]): T[] {
  const head = order.length;
  const valid =
    head <= items.length &&
    new Set(order).size === head &&
    order.every((n) => Number.isInteger(n) && n >= 1 && n <= head);
  if (!valid) {
    return [...items];
  }
  return [...order.map((n) => items[n - 1] as T), ...items.slice(head)];
}
