import { isKawalError } from '@kawal/core';

import { canAct, ignoreRefusal, reportingToken, rescan } from './actions.ts';
import { contributorsOf } from './contributors.ts';
import { parseReply, stillBlockingReply, summaryChecks, withChecks } from './comments.ts';
import { APPROVE_SCAN, CHECK_NAME, repositoryRef } from './pull-request.ts';
import type { WorkerDeps } from './pull-request.ts';
import { queueRechecks, recheckNote } from './recheck.ts';
import { plain } from './report.ts';

interface EventBase {
  installation?: { id: number };
  repository: { id: number; name: string; owner: { login: string } };
  sender: { login: string; type: string };
}

/** The parts of an `issue_comment` event Kawal uses. */
export interface IssueCommentEvent {
  action: string;
  installation?: { id: number };
  repository: { id: number; name: string; owner: { login: string } };
  issue: { number: number; pull_request?: unknown };
  comment: {
    id?: number;
    body: string;
    user: { login: string; type: string };
  };
  /** On `edited`: the comment's text before the edit, so only what was changed is applied (V3). */
  changes?: { body?: { from?: string } };
  /** Who did it: for an `edited` comment, the person who edited it (or ticked a box in it). */
  sender?: { login: string; type: string };
}

/** `pull_request_review_thread`: someone resolved or reopened a conversation. */
export interface ReviewThreadEvent extends EventBase {
  action: string;
  thread: { node_id: string; comments?: { id: number }[] };
  pull_request: { number: number };
}

/** `pull_request_review_comment`: a comment in the diff, possibly a reply in a thread. */
export interface ReviewCommentEvent extends EventBase {
  action: string;
  comment: {
    id: number;
    body: string;
    in_reply_to_id?: number;
    user: { login: string; type: string };
  };
  pull_request: { number: number };
}

/** `check_run`: the check's Re-run button, or one of its own buttons. */
export interface CheckRunEvent extends EventBase {
  action: string;
  check_run: {
    name: string;
    external_id?: string | null;
    app?: { id: number } | null;
    pull_requests?: { number: number }[];
  };
  requested_action?: { identifier: string };
}

/** `check_suite`: "Re-run all checks". */
export interface CheckSuiteEvent extends EventBase {
  action: string;
  check_suite: {
    head_sha: string;
    app?: { id: number } | null;
    pull_requests?: { number: number }[];
  };
}

/**
 * A reply in the thread of a Kawal comment (FR-PR-09): `false positive: <reason>` (also `won't
 * fix:` and `used in tests:`) ignores the finding, with the same rules as `/kawal ignore`; `why?`
 * gets an explanation. Any other reply is conversation, and Kawal stays out of it.
 */
export async function handleReviewReply(
  deps: WorkerDeps,
  event: ReviewCommentEvent,
  deliveryId: string,
): Promise<void> {
  const parentId = event.comment.in_reply_to_id;
  if (
    event.action !== 'created' ||
    parentId === undefined ||
    event.comment.user.type === 'Bot' ||
    event.installation === undefined
  ) {
    return;
  }
  const repository = repositoryRef(event.repository);
  const ref = { repositoryId: repository.id, pullNumber: event.pull_request.number };
  const finding = deps.state.findingByComment(ref, parentId);
  const reply = parseReply(event.comment.body);
  if (finding === undefined || reply === undefined) {
    return;
  }
  const repo = { owner: repository.owner, name: repository.name };
  const user = event.comment.user.login;
  const installationId = event.installation.id;
  const token = await reportingToken(deps, installationId, repository.id);
  const answer = (text: string) =>
    deps.github.replyToReviewComment(token, repo, ref.pullNumber, parentId, text);
  const current = deps.state.scanFindingByFingerprint(ref, finding.fingerprint);

  if (reply.kind === 'explain') {
    await answer(
      current === undefined || current.explanation === ''
        ? 'This finding is no longer in the latest scan of this pull request.'
        : current.explanation,
    );
    return;
  }
  if (!(await canAct(deps, token, repo, user))) {
    await answer(`@${user} ignoring a finding needs write access to this repository.`);
    return;
  }
  const pr = await deps.github.pullRequest(token, repo, ref.pullNumber);
  const refusal = ignoreRefusal(
    current,
    user,
    current === undefined ? new Set() : await contributorsOf(deps, token, repo, ref, pr.author),
  );
  if (refusal !== undefined || current === undefined || !pr.open) {
    await answer(
      `@${user} this finding ${pr.open ? (refusal ?? '') : 'belongs to a closed pull request'}.`,
    );
    return;
  }
  const added = deps.state.ignore(repository.id, finding.fingerprint, {
    author: user,
    reason: reply.reason,
    pullNumber: ref.pullNumber,
    tier: current.tier,
  });
  deps.log(`github-ui: ${user} ignored ${current.id} on #${String(ref.pullNumber)} by reply`);
  if (!added) {
    await answer('This finding was already ignored.');
    return;
  }
  const others = recheckNote(
    await queueRechecks(deps, {
      installationId,
      repository,
      fingerprints: [finding.fingerprint],
      exceptPull: ref.pullNumber,
      deliveryId,
    }),
  );
  await answer(
    `Ignored in this repository: ${plain(reply.reason)}\n\nIt no longer blocks, here or in other pull requests. Run \`/kawal unignore ${current.id}\` to undo.${others === '' ? '' : `\n\n${others}`}`,
  );
  await rescan(deps, { installationId, repository, pr, deliveryId });
}

/**
 * A person resolved or reopened the thread of a Kawal comment. Resolving only acknowledges: when
 * the finding still blocks, Kawal reopens the thread and says how to fix or ignore it. Reopening
 * the thread of an ignored finding undoes the ignore (write access needed).
 */
export async function handleReviewThread(
  deps: WorkerDeps,
  event: ReviewThreadEvent,
  deliveryId: string,
): Promise<void> {
  // A thread event is a courtesy, never worth a failed (and retried) delivery: log and go on.
  try {
    await reactToThread(deps, event, deliveryId);
  } catch (error) {
    deps.log(
      `github-ui: could not handle a review thread event on #${String(event.pull_request.number)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function reactToThread(
  deps: WorkerDeps,
  event: ReviewThreadEvent,
  deliveryId: string,
): Promise<void> {
  const firstCommentId = event.thread.comments?.[0]?.id;
  // Kawal's own resolving and reopening comes back as events too: those are skipped here.
  if (
    event.sender.type === 'Bot' ||
    event.installation === undefined ||
    firstCommentId === undefined
  ) {
    return;
  }
  const repository = repositoryRef(event.repository);
  const ref = { repositoryId: repository.id, pullNumber: event.pull_request.number };
  const finding = deps.state.findingByComment(ref, firstCommentId);
  if (finding === undefined) {
    return;
  }
  const repo = { owner: repository.owner, name: repository.name };
  const user = event.sender.login;
  const installationId = event.installation.id;
  const current = deps.state.scanFindingByFingerprint(ref, finding.fingerprint);

  if (event.action === 'resolved') {
    // Threads exist only for findings the pull request introduced (inline comments are posted for
    // new findings only), so a `block` tier here is a finding that blocks this pull request (D3).
    if (!finding.open || current?.tier !== 'block') {
      return; // fixed, ignored, or not blocking: resolving it is fine
    }
    const token = await reportingToken(deps, installationId, repository.id);
    await deps.github.setThreadResolved(token, event.thread.node_id, false);
    await deps.github.replyToReviewComment(
      token,
      repo,
      ref.pullNumber,
      firstCommentId,
      stillBlockingReply(),
    );
    deps.log(`github-ui: reopened a blocking finding's thread on #${String(ref.pullNumber)}`);
    return;
  }
  const ignore = deps.state.ignoreOf(repository.id, finding.fingerprint);
  if (event.action !== 'unresolved' || ignore === undefined) {
    return;
  }
  // An ignore made on another pull request is not undone from here: unresolving an old thread
  // must not revoke what a maintainer decided elsewhere. `/kawal unignore <id>` is the way.
  if (ignore.pullNumber !== ref.pullNumber) {
    deps.log(
      `github-ui: ${user} reopened a thread on #${String(ref.pullNumber)}, but its ignore was made on #${String(ignore.pullNumber)}: kept`,
    );
    return;
  }
  const token = await reportingToken(deps, installationId, repository.id);
  if (!(await canAct(deps, token, repo, user))) {
    await deps.github.replyToReviewComment(
      token,
      repo,
      ref.pullNumber,
      firstCommentId,
      `@${user} undoing an ignore needs write access to this repository, so the finding stays ignored.`,
    );
    await deps.github.setThreadResolved(token, event.thread.node_id, true);
    return;
  }
  deps.state.unignore(repository.id, finding.fingerprint, user);
  await restoreComment(deps, token, repo, ref, finding.fingerprint);
  deps.log(
    `github-ui: ${user} undid an ignore on #${String(ref.pullNumber)} by reopening its thread`,
  );
  const others = recheckNote(
    await queueRechecks(deps, {
      installationId,
      repository,
      fingerprints: [finding.fingerprint],
      exceptPull: ref.pullNumber,
      deliveryId,
    }),
  );
  await deps.github.replyToReviewComment(
    token,
    repo,
    ref.pullNumber,
    firstCommentId,
    `@${user} reopened this, so the finding is no longer ignored. Kawal is checking the pull request again.${others === '' ? '' : ` ${others}`}`,
  );
  const pr = await deps.github.pullRequest(token, repo, ref.pullNumber);
  if (pr.open) {
    await rescan(deps, { installationId, repository, pr, deliveryId });
  }
}

/**
 * The check's buttons: GitHub's Re-run (`rerequested`, FR-APP-11) and Kawal's "Approve scan" on a
 * waiting fork pull request (`requested_action`, FR-APP-09). Both scan the pull request's current
 * head, for users with write access.
 */
export async function handleCheckRun(
  deps: WorkerDeps,
  event: CheckRunEvent,
  deliveryId: string,
  retried = false,
): Promise<void> {
  const run = event.check_run;
  const clicked =
    event.action === 'rerequested' ||
    (event.action === 'requested_action' && event.requested_action?.identifier === APPROVE_SCAN);
  if (!clicked || !isOurs(deps, run.name, run.app?.id)) {
    return;
  }
  // The pull request is Kawal's own reference on the run; GitHub lists none for fork branches.
  const fromExternal = Number(run.external_id ?? '');
  const pullNumber =
    Number.isSafeInteger(fromExternal) && fromExternal > 0
      ? fromExternal
      : run.pull_requests?.[0]?.number;
  await rescanFromButton(deps, event, pullNumber, deliveryId, retried);
}

/** "Re-run all checks" on a pull request: Kawal's check runs again. */
export async function handleCheckSuite(
  deps: WorkerDeps,
  event: CheckSuiteEvent,
  deliveryId: string,
  retried = false,
): Promise<void> {
  const suite = event.check_suite;
  if (event.action !== 'rerequested' || !isOurs(deps, CHECK_NAME, suite.app?.id)) {
    return;
  }
  const pullNumber =
    suite.pull_requests?.[0]?.number ?? deps.state.pullForHead(event.repository.id, suite.head_sha);
  await rescanFromButton(deps, event, pullNumber, deliveryId, retried);
}

/**
 * After an ignore is undone: the finding is open again on the pull request with its original
 * comment, so the next scan doesn't post it twice, and the "Ignored by" note is taken off.
 */
export async function restoreComment(
  deps: WorkerDeps,
  token: string,
  repo: { owner: string; name: string },
  ref: { repositoryId: number; pullNumber: number },
  fingerprint: string,
): Promise<void> {
  const reported = deps.state.reopenFinding(ref, fingerprint);
  if (reported?.commentId !== undefined) {
    await deps.github
      .updateReviewComment(token, repo, reported.commentId, reported.body)
      .catch((error: unknown) => {
        // A deleted comment (404): nothing to restore. Any other failure is real.
        if (!(isKawalError(error) && error.message.includes('status 404'))) {
          throw error;
        }
      });
  }
}

function isOurs(deps: WorkerDeps, name: string, appId: number | undefined): boolean {
  // The App ID decides: another App's check could also be called "Kawal".
  return name === CHECK_NAME && appId !== undefined && String(appId) === deps.config.appId;
}

async function rescanFromButton(
  deps: WorkerDeps,
  event: EventBase,
  pullNumber: number | undefined,
  deliveryId: string,
  retried: boolean,
): Promise<void> {
  if (pullNumber === undefined || event.installation === undefined || event.sender.type === 'Bot') {
    return;
  }
  const repository = repositoryRef(event.repository);
  const repo = { owner: repository.owner, name: repository.name };
  const installationId = event.installation.id;
  const token = await reportingToken(deps, installationId, repository.id);
  if (!(await canAct(deps, token, repo, event.sender.login))) {
    return; // GitHub shows these buttons to people with write access; anyone else is ignored
  }
  const pr = await deps.github.pullRequest(token, repo, pullNumber);
  if (!pr.open) {
    return;
  }
  deps.log(
    `github-ui: ${event.sender.login} asked for a scan of #${String(pullNumber)} from the check`,
  );
  await rescan(deps, {
    installationId,
    repository,
    pr,
    deliveryId,
    ...(retried ? { retried } : {}),
  });
}

/** The reason recorded for a finding ticked in the summary comment (who and when are kept too). */
export const SUMMARY_TICK_REASON = "marked as not a real problem in Kawal's summary";

/**
 * A box ticked or unticked in Kawal's summary comment: ticking marks the finding as not a real
 * problem, unticking undoes it, with the same rules as a reply (write access; a pull request's
 * author can't clear a blocking finding in it). A tick that isn't allowed is undone in the comment
 * with a short answer; allowed changes re-check the pull request, which also redraws the summary.
 */
export async function handleSummaryEdit(
  deps: WorkerDeps,
  event: IssueCommentEvent,
  deliveryId: string,
): Promise<void> {
  const sender = event.sender;
  const commentId = event.comment.id;
  if (
    sender === undefined ||
    sender.type === 'Bot' || // Kawal's own redraws come back as edits too
    commentId === undefined ||
    event.installation === undefined ||
    event.issue.pull_request === undefined
  ) {
    return;
  }
  const repository = repositoryRef(event.repository);
  const ref = { repositoryId: repository.id, pullNumber: event.issue.number };
  if (deps.state.summaryComment(ref) !== commentId) {
    return;
  }
  // V3: only the boxes this edit changed count, not every box that differs from the database. If
  // GitHub didn't say what the text was before, nothing is applied.
  const from = event.changes?.body?.from;
  if (from === undefined) {
    deps.log(
      `github-ui: summary edit on #${String(ref.pullNumber)} has no changes.body.from: nothing applied`,
    );
    return;
  }
  const before = summaryChecks(from);
  // Only findings of the latest scan count, whatever someone typed into the comment.
  const changes = [...summaryChecks(event.comment.body)].flatMap(([fingerprint, checked]) => {
    if (!before.has(fingerprint) || before.get(fingerprint) === checked) {
      return [];
    }
    const finding = deps.state.scanFindingByFingerprint(ref, fingerprint);
    const ignored = deps.state.ignoreOf(repository.id, fingerprint) !== undefined;
    return finding !== undefined && checked !== ignored ? [{ fingerprint, checked, finding }] : [];
  });
  if (changes.length === 0) {
    return;
  }
  const repo = { owner: repository.owner, name: repository.name };
  const installationId = event.installation.id;
  const token = await reportingToken(deps, installationId, repository.id);
  const undo = async (
    refused: readonly { fingerprint: string; checked: boolean }[],
    why: string,
  ) => {
    const reverted = new Map(refused.map((change) => [change.fingerprint, !change.checked]));
    // V6: the summary Kawal last wrote, with the boxes put back: not the edited text, which may be
    // older than Kawal's latest redraw or carry other changes.
    await deps.github.updateIssueComment(
      token,
      repo,
      commentId,
      withChecks(deps.state.summaryText(ref) ?? event.comment.body, reverted),
    );
    await deps.github.createIssueComment(token, repo, ref.pullNumber, `@${sender.login} ${why}`);
  };
  if (!(await canAct(deps, token, repo, sender.login))) {
    await undo(
      changes,
      'changing what Kawal ignores needs write access to this repository, so Kawal put the boxes back.',
    );
    return;
  }
  const pr = await deps.github.pullRequest(token, repo, ref.pullNumber);
  if (!pr.open) {
    // V2: as for commands, nothing on a closed pull request changes.
    await undo(changes, 'this pull request is closed, so Kawal put the boxes back.');
    return;
  }
  // One lookup for the whole edit; unticking never needs it.
  const contributors = changes.some((change) => change.checked)
    ? await contributorsOf(deps, token, repo, ref, pr.author)
    : new Set<string>();
  const refused = changes.filter(
    (change) =>
      change.checked && ignoreRefusal(change.finding, sender.login, contributors) !== undefined,
  );
  for (const change of changes.filter((c) => !refused.includes(c))) {
    if (change.checked) {
      deps.state.ignore(repository.id, change.fingerprint, {
        author: sender.login,
        reason: SUMMARY_TICK_REASON,
        pullNumber: ref.pullNumber,
        tier: change.finding.tier,
      });
    } else {
      deps.state.unignore(repository.id, change.fingerprint, sender.login);
      await restoreComment(deps, token, repo, ref, change.fingerprint);
    }
  }
  deps.log(
    `github-ui: ${sender.login} changed ${String(changes.length - refused.length)} finding(s) in the summary of #${String(ref.pullNumber)}`,
  );
  if (refused.length > 0) {
    await undo(
      refused,
      `${refused.map((c) => `\`${c.finding.id}\``).join(', ')} ${refused.length === 1 ? 'is' : 'are'} blocking, and you contributed to this pull request: someone else with write access has to clear ${refused.length === 1 ? 'it' : 'them'}.`,
    );
  }
  if (changes.length > refused.length) {
    // Other pull requests holding a changed finding are checked again too (recheck.ts); the
    // summary has no reply to carry their names, so the log does.
    await queueRechecks(deps, {
      installationId,
      repository,
      fingerprints: changes.filter((c) => !refused.includes(c)).map((c) => c.fingerprint),
      exceptPull: ref.pullNumber,
      deliveryId,
    });
    await rescan(deps, { installationId, repository, pr, deliveryId });
  }
}
