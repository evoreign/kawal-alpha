import type { GitHubApp } from '@kawal/github';
import type { ServiceState } from '@kawal/state';

/** The pull request events whose sender pushed commits to the pull request. */
const PUSH_ACTIONS = new Set(['opened', 'synchronize', 'reopened']);

/**
 * Records who pushed, from a `pull_request` webhook: the sender of an `opened`, `synchronize` or
 * `reopened` event. It runs when the delivery is accepted, so it is recorded even when the scan
 * is held back, skipped or waits for a maintainer (FR-PR-10). Anything it cannot read is ignored.
 */
export function recordPusher(state: ServiceState, event: string, payload: string): void {
  if (event !== 'pull_request') {
    return;
  }
  const data = JSON.parse(payload) as {
    action?: unknown;
    sender?: { login?: unknown };
    repository?: { id?: unknown };
    pull_request?: { number?: unknown };
  };
  const login = data.sender?.login;
  const repositoryId = data.repository?.id;
  const pullNumber = data.pull_request?.number;
  if (
    typeof data.action === 'string' &&
    PUSH_ACTIONS.has(data.action) &&
    typeof login === 'string' &&
    login !== '' &&
    typeof repositoryId === 'number' &&
    typeof pullNumber === 'number'
  ) {
    state.recordPusher({ repositoryId, pullNumber }, login);
  }
}

/**
 * Everyone who contributed to a pull request, in lower case (FR-PR-10): its opener, the accounts
 * that pushed to it as Kawal saw it, and the GitHub accounts that are author or committer of one
 * of its commits. None of them may clear a blocking finding of that pull request on their own.
 *
 * It costs one GitHub call. An error is thrown like any other GitHub error: it is never read as
 * "no contributors". GitHub lists at most 250 commits; past that, the commits it returned, the
 * opener and the recorded pushers are used.
 */
export async function contributorsOf(
  deps: {
    readonly github: Pick<GitHubApp, 'pullRequestCommitLogins'>;
    readonly state: Pick<ServiceState, 'pushers'>;
    readonly log: (line: string) => void;
  },
  token: string,
  repo: { owner: string; name: string },
  ref: { repositoryId: number; pullNumber: number },
  opener: string,
): Promise<ReadonlySet<string>> {
  const commits = await deps.github.pullRequestCommitLogins(token, repo, ref.pullNumber);
  if (commits.truncated) {
    deps.log(
      `contributors: #${String(ref.pullNumber)} has 250 commits or more, and GitHub lists no more than that: later commits are not checked`,
    );
  }
  return new Set(
    [opener, ...deps.state.pushers(ref), ...commits.logins]
      .filter((login) => login !== '')
      .map((login) => login.toLowerCase()),
  );
}
