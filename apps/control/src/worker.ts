import { recordPullOutcome } from './outcomes.ts';
import type { Delivery } from '@kawal/state';

import { reportingToken, rescan } from './actions.ts';
import { inAuthorScope } from './author-scope.ts';
import { handleCommand, parseCommand } from './commands.ts';
import {
  handleCheckRun,
  handleCheckSuite,
  handleReviewReply,
  handleReviewThread,
  handleSummaryEdit,
} from './github-ui.ts';
import type {
  CheckRunEvent,
  IssueCommentEvent,
  CheckSuiteEvent,
  ReviewCommentEvent,
  ReviewThreadEvent,
} from './github-ui.ts';
import {
  analysisKeyOf,
  giveUpOnAnalysis,
  MAX_ATTEMPTS,
  repositoryRef,
  scanPullRequest,
} from './pull-request.ts';
import type { RepositoryRef, WorkerDeps } from './pull-request.ts';
import { RECHECK_EVENT } from './internal-events.ts';
import { handleRecheck } from './recheck.ts';

/** Pull request actions that bring new code to scan. */
const SCAN_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

/** The parts of a `pull_request` event Kawal uses. */
interface PullRequestEvent {
  action: string;
  installation?: { id: number };
  repository: { id: number; name: string; owner: { login: string } };
  pull_request: {
    number: number;
    draft?: boolean;
    /** On `closed`: whether it was merged. */
    merged?: boolean;
    author_association: string;
    user?: { login: string } | null;
    head: { sha: string; repo: { id: number } | null };
    base: { sha: string; repo: { id: number } };
  };
  /** On `edited`: what changed, e.g. `base` when the pull request now targets another branch. */
  changes?: { base?: unknown };
}

/**
 * Events whose failed delivery is tried again. Scans are safe to repeat: the analysis claim means
 * a head is never scanned twice, and a resumed claim keeps its check run. Replies, commands and
 * conversation events are not retried: they post comments, so a retry after a half-finished run
 * could answer twice (the process-restart resume still covers them).
 */
const RETRIED_EVENTS = new Set([
  'pull_request',
  // A re-check after an ignore change scans like a button does, so it is retried the same way: if
  // it failed on a GitHub error, the pull request would keep a verdict that no longer holds.
  RECHECK_EVENT,
  'check_run',
  'check_suite',
  'installation',
  'installation_repositories',
]);

/** How long a failed delivery waits before its next try: 30 s, then 60 s, then 120 s. */
const retryBackoffMs = (attempts: number): number => 30_000 * 2 ** (attempts - 1);

/** How long the loop waits after the state database itself fails. */
const STATE_ERROR_BACKOFF_MS = 1_000;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Works through pending deliveries one at a time until none is left. */
export async function drainInbox(deps: WorkerDeps): Promise<void> {
  const quietMs = deps.config.quietSeconds * 1000;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // B15: an error from the state database must not become an unhandled rejection (that would end
  // the process): it is logged, and the loop backs off. A delivery whose state can't be written is
  // tried once more, then left; the next sweep of the loop picks up what it can.
  const record = async (action: () => void, what: string): Promise<void> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        action();
        return;
      } catch (error) {
        deps.log(`worker: could not ${what}: ${errorText(error)}`);
        await sleep(STATE_ERROR_BACKOFF_MS);
      }
    }
  };
  for (;;) {
    // Shutting down: finish nothing new; what is pending stays for the next start.
    if (deps.stop?.stopping === true) {
      return;
    }
    let delivery: Delivery | undefined;
    try {
      delivery = deps.state.next(quietMs);
    } catch (error) {
      deps.log(`worker: could not read the inbox: ${errorText(error)}`);
      await sleep(STATE_ERROR_BACKOFF_MS);
      return; // the periodic wake-up calls the loop again
    }
    if (delivery === undefined) {
      return;
    }
    const { id } = delivery;
    if (deps.stop !== undefined) {
      deps.stop.current = id;
    }
    try {
      // A delivery that kept failing (or stopping the process) is given up on, not retried forever.
      if (delivery.attempts > MAX_ATTEMPTS) {
        await giveUp(delivery, deps);
        await record(() => {
          deps.state.finish(id, `gave up after ${String(MAX_ATTEMPTS)} attempts`);
        }, `finish ${id}`);
        continue;
      }
      if (delivery.dropped === true) {
        // H4: its repository was purged while it waited.
        deps.log(`worker: ${delivery.event} ${id} dropped: its repository's data was deleted`);
        await record(() => {
          deps.state.finish(id);
        }, `finish ${id}`);
        continue;
      }
      await handleDelivery(delivery, deps);
      if (delivery.attempts > 1 && delivery.event !== 'pull_request') {
        await resumeRescans(delivery, deps);
      }
      await record(() => {
        deps.state.finish(id);
      }, `finish ${id}`);
    } catch (error) {
      // A shutdown gave this delivery back to the inbox: it is not a failure, and not counted.
      if (deps.stop?.handedBack === id) {
        return;
      }
      const reason = errorText(error);
      deps.log(`worker: ${delivery.event} ${id} failed: ${reason}`);
      if (RETRIED_EVENTS.has(delivery.event) && delivery.attempts <= MAX_ATTEMPTS) {
        // Failures are no longer final. After the last try the next start gives up (closing the
        // check), as for a delivery the process stopped on.
        const attempts = delivery.attempts;
        await record(() => {
          deps.state.retry(id, reason, retryBackoffMs(attempts));
        }, `queue ${id} again`);
      } else {
        await record(() => {
          deps.state.finish(id, reason);
        }, `finish ${id}`);
      }
    }
  }
}

async function handleDelivery(delivery: Delivery, deps: WorkerDeps): Promise<void> {
  const payload: unknown = JSON.parse(delivery.payload);
  const retried = RETRIED_EVENTS.has(delivery.event);
  const installationId = (payload as { installation?: { id?: unknown } }).installation?.id;
  if (delivery.event === 'installation' || delivery.event === 'installation_repositories') {
    handleInstallation(deps, delivery.event, payload as InstallationEvent);
    return;
  }
  // A suspended installation is paused: its events are not handled (FR-APP-13).
  if (typeof installationId === 'number' && deps.state.isSuspended(installationId)) {
    deps.log(`worker: skipped ${delivery.event} ${delivery.id}: the installation is suspended`);
    return;
  }
  if (delivery.event === RECHECK_EVENT) {
    await handleRecheck(deps, payload as Parameters<typeof handleRecheck>[1], delivery.id, retried);
    return;
  }
  if (delivery.event === 'pull_request') {
    const event = JSON.parse(delivery.payload) as PullRequestEvent;
    const pr = event.pull_request;
    // FR-APP-16: a closed pull request (merged or not) is not scanned; what became of its findings is kept.
    if (event.action === 'closed' && event.installation !== undefined) {
      if (!inAuthorScope(deps.config.authors, pr.user?.login ?? '')) {
        return;
      }
      recordPullOutcome(deps.state, deps.log, {
        installationId: event.installation.id,
        repositoryId: event.repository.id,
        owner: event.repository.owner.login,
        repo: event.repository.name,
        pullNumber: pr.number,
        merged: pr.merged === true,
      });
      return;
    }
    // A new target branch changes what the pull request adds, so it is checked again.
    const newBase = event.action === 'edited' && event.changes?.base !== undefined;
    if (
      !(SCAN_ACTIONS.has(event.action) || newBase) ||
      pr.draft === true ||
      event.installation === undefined
    ) {
      return;
    }
    // B12: a command or rescan during this push's quiet period already scanned this head (under
    // its own analysis key), so the held push doesn't scan it again. A new target branch is
    // different: the rescan's base is not known here.
    if (!newBase && deps.state.completedRescanExists(event.repository.id, pr.number, pr.head.sha)) {
      deps.log(
        `worker: skipped pull_request ${delivery.id}: #${String(pr.number)} at ${pr.head.sha.slice(0, 12)} was already rescanned`,
      );
      return;
    }
    await scanPullRequest(deps, {
      installationId: event.installation.id,
      repository: repositoryRef(event.repository),
      pr: {
        number: pr.number,
        open: true,
        draft: false,
        authorAssociation: pr.author_association,
        author: pr.user?.login ?? '',
        headSha: pr.head.sha,
        headRepoId: pr.head.repo?.id,
        baseSha: pr.base.sha,
        baseRepoId: pr.base.repo.id,
      },
      // One analysis per repository, PR, and head commit (FR-APP-05); redeliveries change nothing.
      analysisKey: pullRequestKey(event, delivery.id),
      deliveryId: delivery.id,
      approved: false,
      retried,
    });
    return;
  }
  if (delivery.event === 'issue_comment') {
    const event = JSON.parse(delivery.payload) as IssueCommentEvent;
    // A box ticked in Kawal's summary comment arrives as an edit of that comment.
    if (event.action === 'edited') {
      await handleSummaryEdit(deps, event, delivery.id);
      return;
    }
    // Commands are read from new comments on pull requests, never from bots (Kawal included).
    if (
      event.action !== 'created' ||
      event.issue.pull_request === undefined ||
      event.installation === undefined ||
      event.comment.user.type === 'Bot'
    ) {
      return;
    }
    const command = parseCommand(event.comment.body);
    if (command !== undefined) {
      await handleCommand(deps, event, command, delivery.id);
    }
    return;
  }
  // GitHub's own UI: replies and conversations on Kawal's comments, and the check's buttons.
  switch (delivery.event) {
    case 'pull_request_review_comment':
      await handleReviewReply(deps, payload as ReviewCommentEvent, delivery.id);
      break;
    case 'pull_request_review_thread':
      await handleReviewThread(deps, payload as ReviewThreadEvent, delivery.id);
      break;
    case 'check_run':
      await handleCheckRun(deps, payload as CheckRunEvent, delivery.id, retried);
      break;
    case 'check_suite':
      await handleCheckSuite(deps, payload as CheckSuiteEvent, delivery.id, retried);
      break;
    default:
    // Other events (installations) come later.
  }
}

/** Closes what a given-up delivery left open: the check of its pull request analysis. */
async function giveUp(delivery: Delivery, deps: WorkerDeps): Promise<void> {
  deps.log(
    `worker: giving up on ${delivery.event} ${delivery.id} after ${String(MAX_ATTEMPTS)} attempts`,
  );
  if (delivery.event !== 'pull_request') {
    // A command, reply or button: close the checks of the rescans it started and never finished.
    const where = whereOf(delivery);
    for (const analysis of deps.state.unfinishedAnalysesOf(delivery.id)) {
      if (where === undefined) {
        deps.state.completeAnalysis(analysis.key);
      } else {
        await giveUpOnAnalysis(deps, where.installationId, where.repository, analysis.key);
      }
    }
    return;
  }
  const event = JSON.parse(delivery.payload) as PullRequestEvent;
  if (event.installation === undefined) {
    return;
  }
  await giveUpOnAnalysis(
    deps,
    event.installation.id,
    repositoryRef(event.repository),
    pullRequestKey(event, delivery.id),
  );
}

/**
 * The analysis key of a `pull_request` delivery: one per head and base commit, except that a base
 * edit (V5) carries the delivery id as rescans do, so it is analyzed again even when the new base
 * branch points at the commit the old one did.
 */
function pullRequestKey(event: PullRequestEvent, deliveryId: string): string {
  const pr = event.pull_request;
  const key = analysisKeyOf(event.repository.id, pr.number, pr.head.sha, pr.base.sha);
  return event.action === 'edited' && event.changes?.base !== undefined
    ? `${key}:${deliveryId}`
    : key;
}

/** The installation and repository a delivery came from, when its payload names both. */
function whereOf(
  delivery: Delivery,
): { installationId: number; repository: RepositoryRef } | undefined {
  const payload = JSON.parse(delivery.payload) as {
    installation?: { id: number };
    repository?: { id: number; name: string; owner: { login: string } };
  };
  return payload.installation === undefined || payload.repository === undefined
    ? undefined
    : { installationId: payload.installation.id, repository: repositoryRef(payload.repository) };
}

/**
 * A retried command, reply or button (the process stopped during its rescan, FR-APP-05). Its
 * handler sees the change already applied and does not rescan again, so the rescan it started is
 * finished here: the pull request is checked again, and a check left over from a head that moved
 * on (or a closed pull request) is closed, so no check stays "in progress".
 */
async function resumeRescans(delivery: Delivery, deps: WorkerDeps): Promise<void> {
  const unfinished = deps.state.unfinishedAnalysesOf(delivery.id);
  const where = whereOf(delivery);
  if (unfinished.length === 0 || where === undefined) {
    return;
  }
  const { installationId, repository } = where;
  // A suspended installation is paused (FR-APP-13): nothing is resumed for it, not even a check.
  if (deps.state.isSuspended(installationId)) {
    return;
  }
  const repo = { owner: repository.owner, name: repository.name };
  const token = await reportingToken(deps, installationId, repository.id);
  // Rescan keys are `repository:pull:head:delivery` (see `rescan`).
  const pulls = new Set(unfinished.map((analysis) => Number(analysis.key.split(':')[1])));
  for (const pullNumber of pulls) {
    const pr = await deps.github.pullRequest(token, repo, pullNumber);
    const current = `${String(repository.id)}:${String(pullNumber)}:${pr.headSha}:${delivery.id}`;
    // First the checks of a head that moved on (or a closed pull request): they are only closed.
    for (const analysis of unfinished) {
      if (
        analysis.key.split(':')[1] !== String(pullNumber) ||
        (pr.open && analysis.key === current)
      ) {
        continue;
      }
      if (analysis.checkRunId !== undefined) {
        await deps.github.updateCheckRun(token, repo, analysis.checkRunId, {
          status: 'completed',
          conclusion: 'skipped',
          output: {
            title: 'Not finished',
            summary:
              'Kawal restarted during this check, and the pull request moved on or closed since, so this check was not finished.',
          },
        });
      }
      deps.state.completeAnalysis(analysis.key);
    }
    if (pr.open) {
      deps.log(`worker: resuming the rescan of #${String(pullNumber)} from ${delivery.id}`);
      await rescan(deps, { installationId, repository, pr, deliveryId: delivery.id });
    }
  }
}

/** The parts of `installation` and `installation_repositories` events Kawal uses. */
interface InstallationEvent {
  action: string;
  installation?: { id: number };
  repositories?: { id: number }[];
  repositories_removed?: { id: number }[];
}

/**
 * The App's installations (FR-APP-13): suspending pauses an installation and unsuspending resumes
 * it; removing the App from repositories, or uninstalling it, deletes what Kawal kept about them.
 */
function handleInstallation(deps: WorkerDeps, event: string, payload: InstallationEvent): void {
  const id = payload.installation?.id;
  if (id === undefined) {
    return;
  }
  if (
    event === 'installation' &&
    (payload.action === 'suspend' || payload.action === 'unsuspend')
  ) {
    deps.state.setSuspended(id, payload.action === 'suspend');
    deps.log(
      `worker: installation ${String(id)} ${payload.action === 'suspend' ? 'suspended' : 'resumed'}`,
    );
    return;
  }
  const removed =
    event === 'installation' && payload.action === 'deleted'
      ? (payload.repositories ?? [])
      : event === 'installation_repositories' && payload.action === 'removed'
        ? (payload.repositories_removed ?? [])
        : [];
  const purged = new Set(removed.map((repository) => repository.id));
  if (event === 'installation' && payload.action === 'deleted') {
    // H3: everything recorded for the installation, not only what the payload lists.
    for (const repository of deps.state.recordedRepositories(id)) {
      purged.add(repository.repositoryId);
    }
  }
  for (const repositoryId of purged) {
    deps.state.purgeRepository(repositoryId);
  }
  if (event === 'installation' && payload.action === 'deleted') {
    deps.state.setSuspended(id, false);
  }
  if (purged.size > 0) {
    deps.log(
      `worker: deleted the data of ${String(purged.size)} repositor${purged.size === 1 ? 'y' : 'ies'} (App removed)`,
    );
  }
}
