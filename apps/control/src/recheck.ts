import { inAuthorScope } from './author-scope.ts';
import { rescan, reportingToken } from './actions.ts';
import { RECHECK_EVENT, RECHECK_ID_PREFIX } from './internal-events.ts';
import { repositoryRef } from './pull-request.ts';
import type { RepositoryRef, WorkerDeps } from './pull-request.ts';

/** The most other pull requests one ignore change re-checks: each is a full scan. */
export const MAX_RECHECKS = 20;

/** The payload of a `kawal_recheck` delivery. */
interface RecheckPayload {
  installation: { id: number };
  repository: { id: number; name: string; owner: { login: string } };
  pull_number: number;
  /** The head commit the pull request's stored scan was made of. */
  head_sha: string;
}

/** What `queueRechecks` did: the pull requests queued, how many were over the cap, and whether the lookup failed. */
export interface RecheckQueue {
  readonly pulls: readonly number[];
  readonly overCap: number;
  readonly failed: boolean;
}

/**
 * An ignore applies to the whole repository, so after one is added or removed, every other open
 * pull request whose latest scan holds that finding is checked again, or its check keeps showing
 * the old verdict until its next push (FR-PR-10). Each is queued as its own delivery, so none runs
 * inside the command that asked. The ID comes from the command's delivery, the repository and the
 * pull request, so a redelivered command queues nothing twice.
 *
 * Only a pull request whose current head is the head its stored scan was made of is queued: a head
 * nobody scanned (a fork's newer commit waiting for approval) is never scanned this way. Drafts,
 * closed pull requests and authors outside `KAWAL_AUTHORS` are left out. No pull request is left
 * out because its verdict "would not change": that cannot be told without reading its commits.
 * At most `MAX_RECHECKS` are queued, the lowest numbers first.
 */
export async function queueRechecks(
  deps: WorkerDeps,
  input: {
    readonly installationId: number;
    readonly repository: RepositoryRef;
    readonly fingerprints: readonly string[];
    readonly exceptPull: number;
    readonly deliveryId: string;
  },
): Promise<RecheckQueue> {
  const { repository } = input;
  const stored = deps.state.pullsHoldingFinding(
    repository.id,
    input.fingerprints,
    input.exceptPull,
  );
  if (stored.length === 0) {
    return { pulls: [], overCap: 0, failed: false };
  }
  try {
    const token = await reportingToken(deps, input.installationId, repository.id);
    const open = new Map(
      (
        await deps.github.openPullRequests(token, {
          owner: repository.owner,
          name: repository.name,
        })
      ).map((pr) => [pr.number, pr]),
    );
    const eligible = stored.filter((entry) => {
      const live = open.get(entry.pullNumber);
      return (
        live !== undefined &&
        !live.draft &&
        live.headSha === entry.headSha &&
        inAuthorScope(deps.config.authors, live.author)
      );
    });
    const pulls: number[] = [];
    for (const entry of eligible.slice(0, MAX_RECHECKS)) {
      const payload: RecheckPayload = {
        installation: { id: input.installationId },
        repository: {
          id: repository.id,
          name: repository.name,
          owner: { login: repository.owner },
        },
        pull_number: entry.pullNumber,
        head_sha: entry.headSha,
      };
      const id = `${RECHECK_ID_PREFIX}${String(repository.id)}-${String(entry.pullNumber)}-${input.deliveryId}`;
      if (deps.state.accept(id, RECHECK_EVENT, JSON.stringify(payload))) {
        pulls.push(entry.pullNumber);
      }
    }
    const overCap = Math.max(0, eligible.length - MAX_RECHECKS);
    deps.log(
      `recheck: ${String(pulls.length)} other pull request(s) of ${repository.owner}/${repository.name} queued${overCap > 0 ? `, ${String(overCap)} over the cap of ${String(MAX_RECHECKS)} not re-checked` : ''}`,
    );
    return { pulls, overCap, failed: false };
  } catch (error) {
    // The ignore is already saved: a failed lookup must not undo it or hide the reply.
    deps.log(
      `recheck: could not look for other pull requests: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { pulls: [], overCap: 0, failed: true };
  }
}

/** A sentence for the reply naming the other pull requests being checked, or '' when there are none. */
export function recheckNote(queue: RecheckQueue): string {
  const names = queue.pulls.map((number) => `#${String(number)}`);
  const list =
    names.length <= 1
      ? names.join('')
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1] ?? ''}`;
  return [
    names.length > 0 ? `Also re-checking ${list}.` : '',
    queue.overCap > 0
      ? `${String(queue.overCap)} more pull request${queue.overCap === 1 ? ' was' : 's were'} not re-checked (the limit is ${String(MAX_RECHECKS)} at a time): ${queue.overCap === 1 ? 'it is' : 'they are'} checked at the next push or \`/kawal rescan\`.`
      : '',
    queue.failed
      ? 'Kawal could not look for other pull requests to re-check; they are checked at their next push.'
      : '',
  ]
    .filter((line) => line !== '')
    .join(' ');
}

/**
 * Handles a `kawal_recheck` delivery: scans the pull request again with the current ignores, as a
 * rescan does, if it is still open, not a draft, still in scope, and still at the head its stored
 * scan was made of. A head that moved is left to its own push scan.
 */
export async function handleRecheck(
  deps: WorkerDeps,
  payload: RecheckPayload,
  deliveryId: string,
  retried: boolean,
): Promise<void> {
  const repository = repositoryRef(payload.repository);
  const repo = { owner: repository.owner, name: repository.name };
  const token = await reportingToken(deps, payload.installation.id, repository.id);
  const pr = await deps.github.pullRequest(token, repo, payload.pull_number);
  const ref = { repositoryId: repository.id, pullNumber: pr.number };
  const why = !pr.open
    ? 'it is closed'
    : pr.draft
      ? 'it is a draft'
      : pr.headSha !== payload.head_sha || deps.state.scannedHead(ref) !== pr.headSha
        ? 'its head is not the one that was scanned'
        : !inAuthorScope(deps.config.authors, pr.author)
          ? 'its author is not in KAWAL_AUTHORS'
          : undefined;
  if (why !== undefined) {
    deps.log(`recheck: #${String(pr.number)} skipped: ${why}`);
    return;
  }
  deps.log(`recheck: #${String(pr.number)} is checked again after an ignore change`);
  await rescan(deps, {
    installationId: payload.installation.id,
    repository,
    pr,
    deliveryId,
    ...(retried ? { retried } : {}),
  });
}
