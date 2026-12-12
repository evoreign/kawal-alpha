import { LISTING_LIMIT } from '@kawal/github';

import { inAuthorScope } from './author-scope.ts';
import { analysisKeyOf, completeCheckRun, noteRepository } from './pull-request.ts';
import type { WorkerDeps } from './pull-request.ts';
import { errorOutput } from './report.ts';

/**
 * How long an analysis may sit without finishing before the sweep takes over: a claim with no
 * check run is released and queued again; a check run nobody is working on is completed.
 */
export const STALE_MS = 15 * 60 * 1000;

/**
 * Missed-event recovery (FR-APP-04). GitHub doesn't redeliver a webhook that failed, for example
 * while the server was off, so Kawal looks for itself: every open, non-draft pull request of every
 * installation whose current head and base commits were never analyzed is queued as an ordinary
 * `pull_request` event. It then goes through the same worker as any webhook, in order, with the
 * same deduplication and the same check for a newer head. The delivery ID comes from the commits
 * (and the quarter hour, so a head whose analysis was released can be queued again later), so
 * running the sweep again right away never queues a pull request twice.
 *
 * The sweep also keeps checks from staying "in progress": it completes the check runs of analyses
 * that nothing is working on any more (L2), and re-queues a claim that never got a check (L1).
 * A failure in one installation or repository is logged and the sweep goes on (L5).
 *
 * Comments, replies, and ticked boxes made while the server was off are not recovered; GitHub
 * lists failed deliveries in the App's settings, where they can be redelivered.
 */
export async function reconcile(deps: WorkerDeps): Promise<{ queued: number; checked: number }> {
  let queued = 0;
  let checked = 0;
  // H2: repositories seen this sweep, and whether every listing worked. Only a complete listing
  // may conclude that a repository is no longer installed.
  const seen = new Set<number>();
  let complete = true;
  const installations = await deps.github.installations();
  // A listing at the paging limit may have been cut: nothing may be concluded from what it lacks.
  if (installations.length >= LISTING_LIMIT) {
    complete = false;
    deps.log(
      `reconcile: ${String(installations.length)} installations listed, maybe more: no repository is purged this sweep`,
    );
  }
  for (const installation of installations) {
    try {
      // L6: GitHub is the truth. A missed `suspend` or `unsuspend` event is repaired here.
      if (installation.suspended !== deps.state.isSuspended(installation.id)) {
        deps.state.setSuspended(installation.id, installation.suspended);
        deps.log(
          `reconcile: installation ${String(installation.id)} is ${installation.suspended ? 'suspended' : 'active'} on GitHub: updated`,
        );
      }
      if (installation.suspended) {
        // A suspended installation still owns its repositories: they count as seen.
        for (const known of deps.state.recordedRepositories(installation.id)) {
          seen.add(known.repositoryId);
        }
        continue;
      }
      // Read-only, for listing; every repository of the installation.
      const { token } = await deps.github.installationToken(installation.id, [], {
        pull_requests: 'read',
        metadata: 'read',
      });
      const listed = await deps.github.installationRepositories(token);
      if (listed.length >= LISTING_LIMIT) {
        complete = false;
        deps.log(
          `reconcile: installation ${String(installation.id)} lists ${String(listed.length)} repositories, maybe more: no repository is purged this sweep`,
        );
      }
      for (const repository of listed) {
        seen.add(repository.id);
        // H1/H5: record where the repository lives; a transfer purges the old data first.
        noteRepository(deps, installation.id, repository);
      }
      for (const repository of listed) {
        try {
          const found = await sweepRepository(deps, installation.id, token, repository);
          queued += found.queued;
          checked += found.checked;
        } catch (error) {
          deps.log(
            `reconcile: ${repository.owner}/${repository.name} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    } catch (error) {
      complete = false;
      deps.log(
        `reconcile: installation ${String(installation.id)} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (complete) {
    // H2: GitHub no longer lists these (the App was removed while this server was down).
    for (const gone of deps.state.recordedRepositories()) {
      if (!seen.has(gone.repositoryId)) {
        deps.state.purgeRepository(gone.repositoryId);
        deps.log(
          `reconcile: ${gone.owner}/${gone.name} (${String(gone.repositoryId)}) is no longer installed: its data was deleted`,
        );
      }
    }
  } else {
    deps.log('reconcile: a listing failed, so nothing is purged this sweep');
  }
  return { queued, checked };
}

async function sweepRepository(
  deps: WorkerDeps,
  installationId: number,
  token: string,
  repository: { id: number; owner: string; name: string },
): Promise<{ queued: number; checked: number }> {
  let queued = 0;
  let checked = 0;
  const repo = { owner: repository.owner, name: repository.name };
  // L2: a check Kawal started and nothing is finishing any more is completed, with the
  // administrator's `KAWAL_ON_ERROR`, so it doesn't stay "in progress" forever.
  for (const stale of deps.state.staleUnfinishedChecks(repository.id, STALE_MS)) {
    const { conclusion, title, summary } = errorOutput(
      deps.config.onError,
      'Kawal stopped before finishing. Re-run the check to try again.',
    );
    const done = await completeCheckRun(deps, installationId, repository, stale.checkRunId, {
      status: 'completed',
      conclusion,
      output: { title, summary },
    });
    if (done) {
      deps.state.completeAnalysis(stale.key);
      deps.log(`reconcile: completed the stalled check of ${stale.key}`);
    }
  }
  for (const pr of await deps.github.openPullRequests(token, repo)) {
    checked++;
    const key = analysisKeyOf(repository.id, pr.number, pr.headSha, pr.baseSha);
    // A pull request by an author outside KAWAL_AUTHORS is never scanned (FR-APP-15), so it is
    // not queued again at every sweep.
    if (pr.draft || !inAuthorScope(deps.config.authors, pr.author)) {
      continue;
    }
    if (deps.state.analysisExists(key)) {
      // L1: a claim that never got a check, with nothing working on it, is released to try again.
      if (deps.state.staleClaim(key, STALE_MS) === undefined) {
        continue;
      }
      deps.state.releaseAnalysis(key);
    }
    const payload = {
      action: 'synchronize',
      installation: { id: installationId },
      repository: {
        id: repository.id,
        name: repository.name,
        owner: { login: repository.owner },
      },
      pull_request: {
        number: pr.number,
        draft: false,
        author_association: pr.authorAssociation,
        user: { login: pr.author },
        head: {
          sha: pr.headSha,
          repo: pr.headRepoId === undefined ? null : { id: pr.headRepoId },
        },
        base: { sha: pr.baseSha, repo: { id: pr.baseRepoId } },
      },
    };
    // The quarter hour in the ID lets a head be queued again after an earlier attempt came to
    // nothing; within a quarter hour the same head is queued once.
    const bucket = Math.floor(deps.state.now() / STALE_MS);
    if (
      deps.state.accept(
        `reconcile-${key}-${String(bucket)}`,
        'pull_request',
        JSON.stringify(payload),
      )
    ) {
      queued++;
    }
  }
  return { queued, checked };
}
