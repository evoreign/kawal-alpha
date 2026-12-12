import type { PullRequestInfo } from '@kawal/github';

import { scanPullRequest } from './pull-request.ts';
import type { RepositoryRef, WorkerDeps } from './pull-request.ts';

/** Roles allowed to act on findings and scans (FR-APP-12): write access or higher. */
const ALLOWED_ROLES = new Set(['admin', 'maintain', 'write']);

/** Whether `user` may act on Kawal's findings and scans, checked with GitHub now (FR-APP-12). */
export async function canAct(
  deps: WorkerDeps,
  token: string,
  repo: { owner: string; name: string },
  user: string,
): Promise<boolean> {
  const role = await deps.github.repositoryRole(token, repo, user);
  if (!ALLOWED_ROLES.has(role)) {
    deps.log(`actions: refused ${user} (role ${role})`);
    return false;
  }
  return true;
}

/** A token for answering on a pull request: checks and pull request comments, this repository only. */
export async function reportingToken(
  deps: WorkerDeps,
  installationId: number,
  repositoryId: number,
): Promise<string> {
  return (
    await deps.github.installationToken(installationId, [repositoryId], {
      checks: 'write',
      pull_requests: 'write',
    })
  ).token;
}

/**
 * Why `user` may not ignore a finding, or undefined when they may: it must be a finding of the
 * pull request's latest scan, and someone who did not contribute to the pull request has to accept
 * a blocking finding in it (FR-PR-10). `contributors` is lower case (`contributorsOf`).
 */
export function ignoreRefusal(
  finding: { readonly tier: string } | undefined,
  user: string,
  contributors: ReadonlySet<string>,
): string | undefined {
  if (finding === undefined) {
    return "isn't a finding of this pull request's latest scan";
  }
  // Deliberately by tier, not by "blocks this pull request" (D3): an ignore applies to the whole
  // repository, so a contributor may not silence a blocking-level finding on their own even when it
  // is an existing one that doesn't block their pull request.
  if (finding.tier === 'block' && contributors.has(user.toLowerCase())) {
    return CONTRIBUTOR_REFUSAL;
  }
  return undefined;
}

const CONTRIBUTOR_REFUSAL =
  'is blocking, and you contributed to this pull request (you opened it, pushed to it, or wrote one of its commits): someone else with write access has to ignore it';

/** Scans the pull request's current head again, as a maintainer asked; each request is fresh. */
export function rescan(
  deps: WorkerDeps,
  request: {
    readonly installationId: number;
    readonly repository: RepositoryRef;
    readonly pr: PullRequestInfo;
    readonly deliveryId: string;
    /** Run the AI review even where `.kawal.yml` switched it off (`/kawal review`). */
    readonly forceAi?: boolean;
    /** The delivery behind this rescan is tried again after a failure (the worker's `RETRIED_EVENTS`). */
    readonly retried?: boolean;
  },
): Promise<boolean> {
  const { repository, pr, deliveryId } = request;
  return scanPullRequest(deps, {
    installationId: request.installationId,
    repository,
    pr,
    analysisKey: `${String(repository.id)}:${String(pr.number)}:${pr.headSha}:${deliveryId}`,
    deliveryId,
    approved: true,
    ...(request.forceAi === true ? { forceAi: true } : {}),
    ...(request.retried === true ? { retried: true } : {}),
  });
}
