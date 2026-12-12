import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { isKawalError, KawalError } from '@kawal/core';
import { ANNOTATIONS_PER_REQUEST } from '@kawal/github';
import type { GitHubApp, PullRequestInfo } from '@kawal/github';
import type { DecisionProvider, FactsExtractor, ReviewProvider } from '@kawal/decision';
import type { ServiceState } from '@kawal/state';

import { aiEnabledFor, contextFor } from './ai-config.ts';
import { aiOptedOut } from './ai-optout.ts';
import type { AiJobHandle, AiQueue } from './ai-queue.ts';
import type { AiReviewConfig } from './ai-config.ts';
import { runAiReview } from './ai-review.ts';
import { scanHonoringAuthorRule } from './author-ignores.ts';
import { inAuthorScope } from './author-scope.ts';
import { contributorsOf } from './contributors.ts';
import { fetchPullRequest } from './checkout.ts';
import type { ServerConfig } from './config.ts';
import { otherPullsOnHead } from './head-verdict.ts';
import { prTimings } from './pr-timings.ts';
import { checkOutput, errorOutput, withSharedHead } from './report.ts';
import { reportOnPullRequest } from './reporting.ts';
import { listScope, reasonToSkipTools, runScanCli, structureFor } from './scan.ts';
import type { StructureScan } from './scan.ts';
import type { ScanOutcome } from './scan.ts';
import type { StopSignal } from './shutdown.ts';
import { ensureVmImage, scanInVm } from './vm.ts';
import type { VmProvider, VmRemote } from './vm.ts';
import { tarStream, vmImageInputs } from './vm-inputs.ts';

/** The identifier of the "Approve scan" button on a waiting check. */
export const APPROVE_SCAN = 'approve-scan';

/** The check's name on pull requests. */
export const CHECK_NAME = 'Kawal';

/**
 * Authors who wait for a maintainer before their pull request from a fork is scanned (FR-APP-09):
 * first-time contributors could otherwise make Kawal run their code's analysis for free.
 */
const WAITING_AUTHORS = new Set(['FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE']);

export interface WorkerDeps {
  readonly state: ServiceState;
  readonly github: GitHubApp;
  readonly config: ServerConfig;
  /** The environment for git and the CLI (`childEnv`). */
  readonly env: Record<string, string>;
  readonly log: (line: string) => void;
  /** Waits for `ms`; the worker loop backs off with it after a state error (default: a timer). */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Set when the server is shutting down: the worker takes no new delivery (`shutdown.ts`). */
  readonly stop?: StopSignal;
  /** Disposable VMs for scans (`KAWAL_SANDBOX=railway`, ADR-013); unset: scans run locally. */
  readonly vms?: VmProvider;
  /** The AI review lane (ADR-016): its settings and the provider; unset: the lane is off. */
  readonly ai?: {
    readonly config: AiReviewConfig;
    readonly provider: ReviewProvider;
    /** Jev for shadow decisions (`KAWAL_DECISIONS=shadow`, FR-DEC-11); unset: no decisions. */
    readonly decisions?: DecisionProvider;
    /** Clairic docs facts for the shadow ordering (`KAWAL_DECISIONS_FACTS=on`, FR-DEC-14). */
    readonly facts?: FactsExtractor;
    /** Where AI reviews wait for a slot so they never hold a scan worker; unset: they run inline. */
    readonly queue?: AiQueue;
  };
}

/** A repository as events name it. */
export interface RepositoryRef {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}

export function repositoryRef(repository: {
  id: number;
  name: string;
  owner: { login: string };
}): RepositoryRef {
  return { id: repository.id, owner: repository.owner.login, name: repository.name };
}

/** What `scanPullRequest` needs. */
export interface ScanRequest {
  readonly installationId: number;
  readonly repository: RepositoryRef;
  readonly pr: PullRequestInfo;
  /** Claimed before anything is posted, so each analysis happens once (FR-APP-05). */
  readonly analysisKey: string;
  readonly deliveryId: string;
  /** A maintainer asked for this scan (`/kawal scan`, `/kawal rescan`): no waiting for approval. */
  readonly approved: boolean;
  /** `/kawal review`: run the AI review even where `.kawal.yml` switched it off (FR-AI-14). */
  readonly forceAi?: boolean;
  /**
   * The delivery behind this scan is one the worker tries again after a failure
   * (`RETRIED_EVENTS`). Its check then stays in progress when the scan errors, so the retry can
   * finish it; the give-up path closes it after the last attempt (FR-APP-03).
   */
  readonly retried?: boolean;
}

/** Error codes that a retry cannot fix: the check is completed at once, even for a retried delivery. */
const PERMANENT_ERROR_CODES: ReadonlySet<string> = new Set(['REPO_TOO_LARGE']);

/** The public reason for a failed scan: never the raw message of an error that isn't Kawal's own. */
const publicReason = (error: unknown): string =>
  isKawalError(error) ? `${error.code}: ${error.message}` : 'An internal error occurred.';

/** How much of the reason is stored for the give-up message. */
const REASON_LIMIT = 500;

/** Replaces the full report when GitHub refuses it: no repository content, the verdict stands. */
const FALLBACK_SUMMARY =
  'The scan finished, but GitHub did not accept the full report. The verdict above stands. Re-run the check to see the details.';

/**
 * H1/H5: records which installation a repository belongs to. A repository seen under a new
 * installation (a transfer) has its old data purged first, so the new tenant starts clean.
 */
export function noteRepository(
  deps: WorkerDeps,
  installationId: number,
  repository: { id: number; owner: string; name: string },
): void {
  const from = deps.state.recordRepository({
    repositoryId: repository.id,
    installationId,
    owner: repository.owner,
    name: repository.name,
  });
  if (from !== undefined) {
    deps.log(
      `worker: ${repository.owner}/${repository.name} moved from installation ${String(from)} to ${String(installationId)}: its old data was deleted`,
    );
  }
}

/**
 * Scans a pull request's head and reports it: the Kawal check, then comments. Returns false when
 * the analysis was claimed before, the pull request has moved on, or its author is not one whose
 * pull requests this server reviews (`KAWAL_AUTHORS`, FR-APP-15).
 *
 * Deliveries are handled one at a time, which keeps a push, a reply, and a ticked box from racing
 * each other. What remains is GitHub itself: events can arrive late or out of order. So the pull
 * request is looked up when the scan starts, and again before comments are posted: only its
 * current head is ever reported on the pull request (the check of an older commit still
 * completes, since checks belong to commits).
 */
export async function scanPullRequest(deps: WorkerDeps, request: ScanRequest): Promise<boolean> {
  const { pr, repository } = request;
  const repo = { owner: repository.owner, name: repository.name };
  const label = `${repo.owner}/${repo.name}#${String(pr.number)} at ${pr.headSha.slice(0, 12)}`;
  // Every way to start a scan comes through here, so this is the one place the author is checked:
  // nothing is claimed, checked, commented or sent to the model for anyone else's pull request.
  if (!inAuthorScope(deps.config.authors, pr.author)) {
    deps.log(
      `worker: ${label} skipped: its author (${pr.author || 'unknown'}) is not in KAWAL_AUTHORS`,
    );
    // L7: a resumed delivery may already have a check ("queued"/"in progress") from before
    // `KAWAL_AUTHORS` changed: close it, so it isn't left running.
    const open = deps.state.unfinishedCheckRun(request.analysisKey);
    if (open !== undefined) {
      const done = await completeCheckRun(deps, request.installationId, repository, open, {
        status: 'completed',
        conclusion: 'neutral',
        output: {
          title: 'Not reviewed on this server',
          summary: "This server doesn't review pull requests by this author (`KAWAL_AUTHORS`).",
        },
      });
      if (done) {
        deps.state.completeAnalysis(request.analysisKey);
      }
    }
    return false;
  }
  noteRepository(deps, request.installationId, repository);
  // NFR-09: where this pull request's time goes, logged once its work is done.
  const timings = prTimings(() => Date.now());
  const claim = deps.state.claimAnalysis(request.analysisKey, request.deliveryId);
  if (claim === undefined) {
    deps.log(`worker: ${label} was already analyzed`);
    return false;
  }
  // L1: until a check run exists, any failure releases the claim, so nothing is left claimed
  // without a check (the sweep and the delivery's retry can then start the analysis again).
  let checks: { token: string };
  let checkRunId: number;
  try {
    // Writes checks and pull request comments only: this token never reaches git or the scan.
    checks = await mintChecksToken(deps, request.installationId, repository.id);
    const live = await deps.github.pullRequest(checks.token, repo, pr.number);
    if (!live.open || live.headSha !== pr.headSha) {
      // A newer push (or closing the pull request) made this one moot.
      if (claim.checkRunId !== undefined) {
        await deps.github.updateCheckRun(checks.token, repo, claim.checkRunId, {
          status: 'completed',
          conclusion: 'skipped',
          output: {
            title: 'Superseded',
            summary: 'A newer commit was pushed, so Kawal checked that one instead.',
          },
        });
      }
      deps.state.releaseAnalysis(request.analysisKey);
      deps.log(
        `worker: ${label} skipped: ${live.open ? 'a newer commit was pushed' : 'the pull request is closed'}`,
      );
      return false;
    }
    // A resumed analysis keeps its check run, so no check is left "in progress".
    checkRunId =
      claim.checkRunId ??
      (await createOrAdoptCheckRun(deps, checks.token, repo, pr.headSha, pr.number));
  } catch (error) {
    if (claim.checkRunId === undefined) {
      deps.state.releaseAnalysis(request.analysisKey);
    }
    throw error;
  }
  timings.lap('checkRun');
  deps.state.setAnalysisCheckRun(request.analysisKey, checkRunId);
  deps.state.recordHead(repository.id, pr.headSha, pr.number);
  const fromFork = pr.headRepoId !== pr.baseRepoId;
  if (!request.approved && fromFork && WAITING_AUTHORS.has(pr.authorAssociation)) {
    // `action_required` does not satisfy a required check, where `neutral` would (the note
    // docs/notes/2026-12-04-check-conclusions.md). So a wait never passes a head nobody scanned, and a
    // wait that lands after a red check (a base edit after approval) cannot turn it into a pass.
    await deps.github.updateCheckRun(checks.token, repo, checkRunId, {
      status: 'completed',
      conclusion: 'action_required',
      output: {
        title: 'Waiting for a maintainer',
        summary:
          'This pull request comes from a fork by a first-time contributor, so Kawal does not scan it automatically. A maintainer can start the scan with the **Approve scan** button above, or by commenting `/kawal scan`.',
      },
      actions: [
        {
          label: 'Approve scan',
          description: 'Scan this pull request now',
          identifier: APPROVE_SCAN,
        },
      ],
    });
    deps.state.completeAnalysis(request.analysisKey);
    deps.log(`worker: ${label} waits for a maintainer (fork by a first-time contributor)`);
    return true;
  }

  const dir = await mkdtemp(path.join(deps.config.dataDir, 'checkout-'));
  // Outside the checkout, so the scanned repository can't supply or change it.
  const ignoredFile = `${dir}.ignored.json`;
  let completed = false;
  try {
    // Inside the try: if even this fails, the error path below still completes the check, so it
    // is never left queued.
    await deps.github.updateCheckRun(checks.token, repo, checkRunId, { status: 'in_progress' });
    // A repository too large to fetch safely is refused before anything is downloaded.
    const sizeMb = (await deps.github.repositorySizeKb(checks.token, repo)) / 1024;
    if (sizeMb > deps.config.maxRepoMb) {
      throw new KawalError(
        'REPO_TOO_LARGE',
        `The repository is about ${String(Math.round(sizeMb))} MB, more than this server's limit of ${String(deps.config.maxRepoMb)} MB (KAWAL_MAX_REPO_MB).`,
      );
    }
    // The fetch stage gets a read-only token for this one repository, revoked right after.
    const read = await deps.github.installationToken(request.installationId, [repository.id], {
      contents: 'read',
    });
    let fetchDepth: number;
    try {
      ({ depth: fetchDepth } = await fetchPullRequest({
        dir,
        cloneUrl: `${deps.config.gitUrl}/${repo.owner}/${repo.name}.git`,
        token: read.token,
        headSha: pr.headSha,
        baseSha: pr.baseSha,
        env: deps.env,
      }));
    } finally {
      await deps.github.revokeToken(read.token).catch(() => undefined);
    }
    timings.lap('fetch');
    // SEC-26: with KAWAL_VM_FETCH=on the scan VM fetches the same commits itself, with its own
    // token: this one repository, contents read only, minted just before and revoked right after.
    const vmRemote: VmRemote | undefined = deps.config.vmFetch
      ? {
          cloneUrl: `${deps.config.gitUrl}/${repo.owner}/${repo.name}.git`,
          headSha: pr.headSha,
          baseSha: pr.baseSha,
          depth: fetchDepth,
          token: async () =>
            (
              await deps.github.installationToken(request.installationId, [repository.id], {
                contents: 'read',
              })
            ).token,
          revoke: (token) => deps.github.revokeToken(token),
        }
      : undefined;
    // The AI review lane is off unless the administrator turned it on for this repository (FR-AI-01).
    // A repository can narrow that in its base `.kawal.yml` (FR-AI-14); `/kawal review` overrides it.
    // A5: a forced review is remembered for this head, so a rescan, an ignore or a dismiss of the same
    // head keeps the AI section on even where `.kawal.yml` opts out.
    const prRef = { repositoryId: repository.id, pullNumber: pr.number };
    if (request.forceAi === true && deps.ai !== undefined && aiEnabledFor(deps.ai.config, repo)) {
      deps.state.setAiForced(prRef, pr.headSha);
    }
    const aiOn =
      deps.ai !== undefined &&
      aiEnabledFor(deps.ai.config, repo) &&
      (request.forceAi === true ||
        deps.state.aiForced(prRef, pr.headSha) ||
        !(await aiOptedOut(dir, pr.baseSha, deps.env)));
    timings.lap('optOut');
    // FR-AI-15: the stage chooses the unchanged text only when a block that needs it is on.
    const aiContext = aiOn && contextFor(deps.ai.config, repo).some((kind) => kind !== 'removed');
    // B7: a contributor's own ignores don't apply to blockers of the pull request they contributed
    // to (author-ignores.ts). A GitHub error here fails the scan like any other.
    const contributors = await contributorsOf(deps, checks.token, repo, prRef, pr.author);
    timings.lap('contributors');
    const outcome = await scanHonoringAuthorRule({
      state: deps.state,
      repositoryId: repository.id,
      contributors,
      scan: async (ignored) => {
        await writeFile(ignoredFile, JSON.stringify(ignored));
        return deps.vms === undefined
          ? runScanCli({
              cliPath: deps.config.cliPath,
              dir,
              baseSha: pr.baseSha,
              advisoriesDir: deps.config.advisoriesDir,
              ignoredFile,
              noSandbox: deps.config.unsafeNoSandbox,
              ...(aiOn ? { reviewInput: true } : {}),
              ...(aiContext ? { reviewContext: true } : {}),
              ...structureOption(deps, repository.id, pr.number),
              env: deps.env,
            })
          : scanWithVmIfNeeded(
              deps,
              deps.vms,
              dir,
              pr.baseSha,
              ignored,
              ignoredFile,
              aiOn,
              aiContext,
              structureFor(deps.config.prScope, deps.config.dataDir, repository.id, pr.number),
              vmRemote,
            );
      },
    });
    timings.lap('scan');
    timings.addScan(outcome.timings);
    // L4: the scan may have run a long while, so the token for completing the check and for
    // reporting (a token lives an hour) is minted now, not at the start of the scan.
    checks = await mintChecksToken(deps, request.installationId, repository.id);
    // V5: the same head commit in more than one open pull request gets the stricter verdict.
    const sharing = await otherPullsOnHead(
      deps,
      checks.token,
      repo,
      repository.id,
      pr,
      outcome.blocked,
    );
    const { conclusion, title, summary, annotations } = withSharedHead(
      checkOutput(
        outcome,
        aiOn ? { state: 'ai_separate' } : { state: 'ai_off' },
        deps.config.onError,
      ),
      sharing,
    );
    let annotationsToSend = annotations;
    try {
      await deps.github.updateCheckRun(checks.token, repo, checkRunId, {
        status: 'completed',
        conclusion,
        output: { title, summary, annotations: annotations.slice(0, ANNOTATIONS_PER_REQUEST) },
      });
    } catch (error) {
      // H3: the verdict is known, so it must not turn into the on-error conclusion because GitHub
      // refused the summary or the annotations. Try once more with a short fixed summary.
      const done = await completeCheckRun(deps, request.installationId, repository, checkRunId, {
        status: 'completed',
        conclusion,
        output: { title, summary: FALLBACK_SUMMARY },
      });
      if (!done) {
        throw error;
      }
      deps.log(
        `worker: ${label}: GitHub did not accept the full report, completed with a short one`,
      );
      annotationsToSend = [];
    }
    completed = true;
    deps.state.completeAnalysis(request.analysisKey);
    // GitHub takes 50 annotations per request and appends each batch.
    for (
      let i = ANNOTATIONS_PER_REQUEST;
      i < annotationsToSend.length;
      i += ANNOTATIONS_PER_REQUEST
    ) {
      await deps.github.updateCheckRun(checks.token, repo, checkRunId, {
        output: {
          title,
          summary,
          annotations: annotationsToSend.slice(i, i + ANNOTATIONS_PER_REQUEST),
        },
      });
    }
    deps.log(`worker: ${label}: ${conclusion} (${title})`);
    // Comments follow the pull request's current head only: if it moved during the scan, the
    // newer commit's scan reports instead.
    const now = await deps.github.pullRequest(checks.token, repo, pr.number);
    if (now.headSha !== pr.headSha || !now.open) {
      deps.log(`worker: ${label}: not commenting, the pull request moved on during the scan`);
      return true;
    }
    // After the check: a failure here leaves the check's verdict as it is.
    const reported = await reportOnPullRequest({
      github: deps.github,
      state: deps.state,
      token: checks.token,
      repo,
      ref: { repositoryId: repository.id, pullNumber: pr.number },
      headSha: pr.headSha,
      dir,
      outcome,
      env: deps.env,
      log: deps.log,
      status: aiOn ? { state: 'ai_running' } : { state: 'ai_off' },
    });
    deps.log(
      `worker: ${label}: commented on ${String(reported.commented)}, marked ${String(reported.fixed)} fixed`,
    );
    timings.lap('post');
    if (!aiOn) {
      deps.log(`worker: ${label}: timings ${timings.json()}`);
    }
    // The AI review comes last and can only add to what is posted: the check and the comments are
    // final, and any failure here leaves them standing, with the status line saying why (FR-AI-03).
    if (aiOn) {
      const { queue, ...aiDeps } = deps.ai;
      const startedAt = Date.now();
      const review = async (handle?: AiJobHandle): Promise<void> => {
        timings.lap('aiWait');
        let ai: Awaited<ReturnType<typeof runAiReview>>;
        try {
          ai = await runAiReview(
            {
              ...aiDeps,
              state: deps.state,
              github: deps.github,
              log: deps.log,
              now: () => Date.now(),
              sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            },
            {
              installationId: request.installationId,
              repo,
              ref: { repositoryId: repository.id, pullNumber: pr.number },
              headSha: pr.headSha,
              token: checks.token,
              outcome,
              startedAt,
              ...(handle === undefined ? {} : { isSuperseded: handle.superseded }),
              onTimings: ({ warm, lanes }) => {
                timings.set('aiWarm', warm);
                timings.set('aiLanes', lanes);
              },
            },
          );
        } catch (error) {
          deps.log(
            `worker: ${label}: the AI review failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          ai = { status: { state: 'ai_unavailable', reason: 'an error occurred' }, items: 0 };
        }
        if (ai.abandoned === true) {
          // Superseded, suspended or purged: whoever replaced this job writes the summary (V4, A7).
          return;
        }
        try {
          await reported.refreshSummary({
            status: ai.status,
            ...(ai.section === undefined ? {} : { section: ai.section }),
            items: ai.items,
            ...(ai.partial === true ? { partial: true } : {}),
          });
        } catch (error) {
          deps.log(
            `worker: ${label}: could not update the summary after the AI review: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        timings.lap('aiTotal');
        deps.log(`worker: ${label}: timings ${timings.json()}`);
      };
      if (queue === undefined) {
        await review();
      } else {
        // One AI job per pull request (A4): a newer one replaces a waiting job and supersedes a running one.
        queue.add(`${String(repository.id)}#${String(pr.number)}`, review, () => {
          deps.log(`worker: ${label}: a newer AI review replaced this one while it waited`);
        });
      }
    }
  } catch (error) {
    if (completed) {
      throw error;
    }
    const reason = publicReason(error);
    // Recorded for the give-up path (FR-APP-03), and so that a scan that failed is not taken as the
    // answer to a scan command that waited behind it (FR-APP-12).
    deps.state.setAnalysisError(request.analysisKey, reason.slice(0, REASON_LIMIT));
    if (
      request.retried === true &&
      !(isKawalError(error) && PERMANENT_ERROR_CODES.has(error.code))
    ) {
      // The worker tries this delivery again and resumes this check run; the give-up path closes
      // it after the last attempt, saying why.
      throw error;
    }
    const { conclusion, title, summary } = errorOutput(deps.config.onError, reason);
    // L2: if the check can't be completed even with a fresh token, the analysis stays unfinished
    // with its check run id, and the sweep completes it later.
    const done = await completeCheckRun(deps, request.installationId, repository, checkRunId, {
      status: 'completed',
      conclusion,
      output: { title, summary },
    });
    if (done) {
      deps.state.completeAnalysis(request.analysisKey);
    }
    throw error;
  } finally {
    // A leftover is removed at the next start; failing to delete must not replace the scan's result.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      (error: unknown) => {
        deps.log(
          `worker: could not remove the checkout of ${label}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    await rm(ignoredFile, { force: true });
  }
  return true;
}

/** How many times a delivery is tried before Kawal gives up on it. */
export const MAX_ATTEMPTS = 3;

/**
 * Closes the check of an analysis that kept failing, so it doesn't stay "in progress": it
 * completes with `KAWAL_ON_ERROR` and says Kawal stopped retrying.
 */
export async function giveUpOnAnalysis(
  deps: WorkerDeps,
  installationId: number,
  repository: RepositoryRef,
  analysisKey: string,
): Promise<void> {
  const checkRunId = deps.state.unfinishedCheckRun(analysisKey);
  if (checkRunId !== undefined) {
    const why = deps.state.analysisError(analysisKey);
    const { conclusion, title, summary } = errorOutput(
      deps.config.onError,
      `Kawal stopped retrying after ${String(MAX_ATTEMPTS)} attempts${why === undefined ? '' : ` (${why})`}. Re-run the check to try again.`,
    );
    const done = await completeCheckRun(deps, installationId, repository, checkRunId, {
      status: 'completed',
      conclusion,
      output: { title, summary },
    });
    if (!done) {
      // L2: left unfinished with its check run id; the sweep completes it.
      return;
    }
  }
  deps.state.completeAnalysis(analysisKey);
}

/** A token for the checks and comments of one repository (one hour; mint it where it is used). */
export async function mintChecksToken(
  deps: WorkerDeps,
  installationId: number,
  repositoryId: number,
): Promise<{ token: string }> {
  return deps.github.installationToken(installationId, [repositoryId], {
    checks: 'write',
    pull_requests: 'write',
  });
}

/**
 * Updates a check run to completed with a fresh token. If that fails (an expired or revoked token,
 * GitHub unreachable for a moment), it mints another token and tries once more. Returns whether
 * the check is completed; a failure is logged, never thrown, so it can't replace the real error.
 */
export async function completeCheckRun(
  deps: WorkerDeps,
  installationId: number,
  repository: RepositoryRef,
  checkRunId: number,
  update: Parameters<GitHubApp['updateCheckRun']>[3],
): Promise<boolean> {
  const repo = { owner: repository.owner, name: repository.name };
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { token } = await mintChecksToken(deps, installationId, repository.id);
      await deps.github.updateCheckRun(token, repo, checkRunId, update);
      return true;
    } catch (error) {
      lastError = error;
    }
  }
  deps.log(
    `worker: could not complete check run ${String(checkRunId)} of ${repo.owner}/${repo.name}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
  return false;
}

/** The key of the automatic analysis of a pull request event: one per head and base commit. */
export function analysisKeyOf(
  repositoryId: number,
  pullNumber: number,
  headSha: string,
  baseSha: string,
): string {
  return `${String(repositoryId)}:${String(pullNumber)}:${headSha}:${baseSha}`;
}

/**
 * In Railway sandbox mode, a VM only when the change needs one (ADR-013): a change with nothing in
 * scope, or only dependency files, needs neither gitleaks nor Opengrep, so it is scanned here
 * without a VM (the dependency check is Kawal's own code) and says why the tools were skipped.
 * `KAWAL_VM_ALWAYS=1` turns this off.
 */
async function scanWithVmIfNeeded(
  deps: WorkerDeps,
  vms: VmProvider,
  dir: string,
  baseSha: string,
  ignored: readonly string[],
  ignoredFile: string,
  reviewInput: boolean,
  reviewContext: boolean,
  structure: StructureScan | undefined,
  remote?: VmRemote,
): Promise<ScanOutcome> {
  const skipReason = deps.config.vmAlways
    ? undefined
    : reasonToSkipTools(
        await listScope({ cliPath: deps.config.cliPath, dir, baseSha, env: deps.env }),
      );
  if (skipReason === undefined) {
    return scanInRailwayVm(
      deps,
      vms,
      dir,
      baseSha,
      ignored,
      reviewInput,
      reviewContext,
      structure,
      remote,
    );
  }
  deps.log(`vm: no VM for this scan: ${skipReason}`);
  return runScanCli({
    cliPath: deps.config.cliPath,
    dir,
    baseSha,
    advisoriesDir: deps.config.advisoriesDir,
    ignoredFile,
    noSandbox: true,
    skipToolsReason: skipReason,
    ...(reviewInput ? { reviewInput: true } : {}),
    // No review context here either: the server's own process does not read unchanged files.
    // No whole-repository structure here, on purpose: this scan runs in the server's own process,
    // which reads only the dependency files. Parsing every file belongs in the VM or the Docker
    // stage (ADR-019); the server process never parses repository content.
    env: deps.env,
  });
}

/**
 * A scan in a fresh Railway Sandbox VM (ADR-013): Kawal's VM image is made ready (built once per
 * code and advisory snapshot), then the checkout goes into a new VM, the scan runs there, and the
 * VM is destroyed.
 */
async function scanInRailwayVm(
  deps: WorkerDeps,
  vms: VmProvider,
  dir: string,
  baseSha: string,
  ignored: readonly string[],
  reviewInput: boolean,
  reviewContext: boolean,
  structure: StructureScan | undefined,
  remote?: VmRemote,
): Promise<ScanOutcome> {
  const { inputs, cleanup } = await vmImageInputs({
    cliPath: deps.config.cliPath,
    advisoriesDir: deps.config.advisoriesDir,
    env: deps.env,
  });
  try {
    const image = await ensureVmImage(vms, inputs, deps.log);
    return await scanInVm(
      vms,
      {
        image,
        checkout: tarStream(dir, ['.'], deps.env),
        baseSha,
        ignored,
        ...(remote === undefined ? {} : { remote }),
        ...(reviewInput ? { reviewInput: true } : {}),
        ...(reviewContext ? { reviewContext: true } : {}),
        // The VM is new for every scan: the repository's pack goes in with the checkout and the
        // updated one comes back, to be validated here (ADR-019 step 2).
        ...(structure === undefined ? {} : { structure }),
      },
      deps.log,
    );
  } finally {
    await cleanup();
  }
}

/** `--scope repository` and this pull request's structure cache, when `KAWAL_PR_SCOPE` asks for it. */
function structureOption(
  deps: WorkerDeps,
  repositoryId: number,
  pullNumber: number,
): { structure: NonNullable<ReturnType<typeof structureFor>> } | Record<string, never> {
  const structure = structureFor(
    deps.config.prScope,
    deps.config.dataDir,
    repositoryId,
    pullNumber,
  );
  return structure === undefined ? {} : { structure };
}

/** A check run Kawal made this recently on the commit counts as the one a lost reply hid (G3). */
const ADOPT_WITHIN_MS = 10 * 60_000;

/**
 * Creates the check run. Creating is a POST and is not retried, so when the reply is lost
 * (timeout, network error) GitHub may still have made the run; a second one would leave the first
 * "Queued" forever. So after a failure, the commit's check runs are looked at (a GET, safe to
 * repeat): a run with Kawal's name and this pull request's number, made in the last few minutes,
 * is adopted. Otherwise the original error is thrown, and the caller releases its claim.
 */
async function createOrAdoptCheckRun(
  deps: WorkerDeps,
  token: string,
  repo: { owner: string; name: string },
  headSha: string,
  pullNumber: number,
): Promise<number> {
  const externalId = String(pullNumber);
  try {
    return await deps.github.createCheckRun(token, repo, headSha, CHECK_NAME, {
      status: 'queued',
      // Check run events name no pull request for fork branches; this does.
      externalId,
    });
  } catch (error) {
    let existing: number | undefined;
    try {
      existing = await deps.github.findCheckRun(
        token,
        repo,
        headSha,
        CHECK_NAME,
        externalId,
        ADOPT_WITHIN_MS,
      );
    } catch {
      // can't look: behave as before the lookup existed
    }
    if (existing === undefined) {
      throw error;
    }
    deps.log(
      `worker: the reply to creating the check run for #${String(pullNumber)} was lost; using run ${String(existing)}, which GitHub made`,
    );
    return existing;
  }
}
