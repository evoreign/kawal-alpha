import type { GitHubApp, PullRequestInfo } from '@kawal/github';
import type { ServiceState } from '@kawal/state';

/**
 * One verdict per commit (V5). A check run belongs to a commit, so when the same head commit is
 * open in more than one pull request of the repository, each pull request's check shows on all of
 * them. This records this pull request's verdict and returns the other open pull requests with
 * that head, with theirs, so the check can be completed with the stricter one.
 */
export async function otherPullsOnHead(
  deps: { readonly state: ServiceState; readonly github: GitHubApp },
  token: string,
  repo: { owner: string; name: string },
  repositoryId: number,
  pr: Pick<PullRequestInfo, 'number' | 'headSha'>,
  blocked: boolean,
): Promise<{ pullNumber: number; blocked: boolean }[]> {
  deps.state.recordVerdict(repositoryId, pr.headSha, pr.number, blocked);
  const others: { pullNumber: number; blocked: boolean }[] = [];
  for (const verdict of deps.state.verdictsForHead(repositoryId, pr.headSha)) {
    if (verdict.pullNumber === pr.number) {
      continue;
    }
    // A closed pull request, or one that has moved on, no longer shares the commit.
    const live = await deps.github
      .pullRequest(token, repo, verdict.pullNumber)
      .catch(() => undefined);
    if (live?.open === true && live.headSha === pr.headSha) {
      others.push(verdict);
    }
  }
  return others;
}
