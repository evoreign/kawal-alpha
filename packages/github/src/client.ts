import { createPrivateKey, createSign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';

import { KawalError } from '@kawal/core';

/** What a GitHub App client needs. The clock is injected (seconds since the epoch). */
export interface GitHubAppOptions {
  /** REST API base URL: `https://api.github.com`, or `https://<host>/api/v3` for GHES (FR-APP-14). */
  readonly apiUrl: string;
  readonly appId: string;
  /** The App's private key (PEM). Kept in memory only. */
  readonly privateKey: string;
  readonly now: () => number;
  /** Replaces `fetch` (tests). */
  readonly fetch?: typeof fetch;
  /** Replaces waiting between retries (tests). */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** An installation access token: valid for one hour, limited to the repositories and permissions asked for. */
export interface InstallationToken {
  readonly token: string;
  readonly expiresAt: string;
}

export type CheckConclusion =
  'success' | 'failure' | 'neutral' | 'cancelled' | 'action_required' | 'skipped' | 'timed_out';

/** The parts of a check run Kawal sets (ARCHITECTURE §12). */
export interface CheckRunUpdate {
  readonly status?: 'queued' | 'in_progress' | 'completed';
  readonly conclusion?: CheckConclusion;
  readonly output?: {
    readonly title: string;
    readonly summary: string;
    /** At most `ANNOTATIONS_PER_REQUEST`; GitHub appends each request's annotations to the run's. */
    readonly annotations?: readonly CheckAnnotation[];
  };
  /** Kawal's own reference for the run (the pull request number), returned in check run events. */
  readonly externalId?: string;
  /**
   * Buttons on the check (at most 3). A click sends a `check_run` event with `requested_action`
   * and the button's identifier.
   */
  readonly actions?: readonly CheckAction[];
}

/** A button on a check run. GitHub's limits: label 20, description 40, identifier 20 characters. */
export interface CheckAction {
  readonly label: string;
  readonly description: string;
  readonly identifier: string;
}

/** A finding shown in the pull request's "Files changed" tab, without a notification. */
export interface CheckAnnotation {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly level: 'notice' | 'warning' | 'failure';
  readonly title: string;
  readonly message: string;
  /** Longer text GitHub shows under the message (`raw_details`, up to 64 KB), for how to verify it. */
  readonly details?: string;
}

/** GitHub accepts at most this many annotations per check run request. */
export const ANNOTATIONS_PER_REQUEST = 50;

/** A pull request review thread, as Kawal tracks it. */
export interface ReviewThread {
  /** The GraphQL node ID, used to resolve or reopen the thread. */
  readonly id: string;
  readonly resolved: boolean;
  /** The REST ID of the thread's first comment: Kawal's comment on a finding. */
  readonly firstCommentId: number | undefined;
}

/** Tries per request, the first included. */
const MAX_TRIES = 3;
/** The longest Kawal waits before retrying; a longer rate limit fails the request instead. */
const MAX_WAIT_MS = 60_000;

/** 1 s, then 2 s, then 4 s. */
function backoff(attempt: number): number {
  return 1000 * 2 ** (attempt - 1);
}

/** GitHub's limit on a check run's summary (FR-APP-07). */
export const CHECK_SUMMARY_LIMIT = 65_535;

/** Comment bodies must stay below 65,536 characters (FR-APP-07). */
export const COMMENT_LIMIT = 65_000;

/** The reactions GitHub allows on a comment. */
export type ReactionContent =
  '+1' | '-1' | 'laugh' | 'confused' | 'heart' | 'hooray' | 'rocket' | 'eyes';

/** A pull request as Kawal uses it. `headRepoId` is unset when the fork was deleted. */
export interface PullRequestInfo {
  readonly number: number;
  readonly open: boolean;
  readonly draft: boolean;
  readonly authorAssociation: string;
  readonly author: string;
  readonly headSha: string;
  readonly headRepoId: number | undefined;
  readonly baseSha: string;
  readonly baseRepoId: number;
  /** The title and description as the author wrote them: untrusted text, for fenced use only. */
  readonly title?: string;
  readonly body?: string;
}

/** One inline comment of a review: on a line of the change, or on the whole file when `line` is unset. */
export interface ReviewComment {
  readonly path: string;
  readonly line?: number;
  readonly body: string;
}

/**
 * A minimal GitHub App client over `fetch`: no SDK, only the calls Kawal makes. It signs the App's
 * own short-lived JWT, exchanges it for installation tokens, and manages check runs. Tokens are
 * never logged or put in error messages.
 */
export class GitHubApp {
  readonly #options: GitHubAppOptions;
  readonly #key: KeyObject;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: GitHubAppOptions) {
    if (!/^[0-9]+$/.test(options.appId)) {
      throw new KawalError('GITHUB_CONFIG_INVALID', 'The App ID must be a number.');
    }
    try {
      this.#key = createPrivateKey(options.privateKey);
    } catch (error) {
      throw new KawalError('GITHUB_CONFIG_INVALID', 'The App private key is not a valid PEM key.', {
        cause: error,
      });
    }
    this.#options = { ...options, apiUrl: options.apiUrl.replace(/\/+$/, '') };
    this.#fetch = options.fetch ?? fetch;
    this.#sleep =
      options.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));
  }

  /**
   * The App's JWT (RS256), valid for 9 minutes from 1 minute ago, to allow for clock drift:
   * GitHub accepts at most 10 minutes.
   */
  appJwt(): string {
    const now = Math.floor(this.#options.now());
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
      iat: now - 60,
      exp: now + 540,
      iss: this.#options.appId,
    })}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(this.#key, 'base64url');
    return `${unsigned}.${signature}`;
  }

  /**
   * An installation token limited to `repositoryIds` and `permissions` (least privilege: the fetch
   * stage gets `contents: read` only, ARCHITECTURE §14.1).
   */
  async installationToken(
    installationId: number,
    repositoryIds: readonly number[],
    permissions: Readonly<Record<string, 'read' | 'write'>>,
  ): Promise<InstallationToken> {
    const data = (await this.#request(
      'POST',
      `/app/installations/${String(installationId)}/access_tokens`,
      `Bearer ${this.appJwt()}`,
      // No repositories listed: every repository of the installation (the reconciler).
      repositoryIds.length === 0 ? { permissions } : { repository_ids: repositoryIds, permissions },
    )) as { token?: unknown; expires_at?: unknown };
    if (typeof data.token !== 'string' || typeof data.expires_at !== 'string') {
      throw apiError('POST access_tokens', 'no token in the response');
    }
    return { token: data.token, expiresAt: data.expires_at };
  }

  /** Revokes an installation token before it expires. */
  async revokeToken(token: string): Promise<void> {
    await this.#request('DELETE', '/installation/token', `Bearer ${token}`);
  }

  async createCheckRun(
    token: string,
    repo: { owner: string; name: string },
    headSha: string,
    name: string,
    update: CheckRunUpdate,
  ): Promise<number> {
    const data = (await this.#request('POST', `${repoPath(repo)}/check-runs`, `Bearer ${token}`, {
      name,
      head_sha: headSha,
      ...checkBody(update),
    })) as { id?: unknown };
    if (typeof data.id !== 'number') {
      throw apiError('POST check-runs', 'no check run ID in the response');
    }
    return data.id;
  }

  /**
   * The newest check run on a commit with this name and `external_id`, created within `withinMs`
   * (G3: a create whose reply was lost may still have made one). A GET, so it is retried safely.
   */
  async findCheckRun(
    token: string,
    repo: { owner: string; name: string },
    headSha: string,
    name: string,
    externalId: string,
    withinMs: number,
  ): Promise<number | undefined> {
    const data = (await this.#request(
      'GET',
      `${repoPath(repo)}/commits/${encodeURIComponent(headSha)}/check-runs?check_name=${encodeURIComponent(name)}&per_page=30`,
      `Bearer ${token}`,
    )) as { check_runs?: unknown };
    const since = this.#options.now() * 1000 - withinMs;
    let found: { id: number; at: number } | undefined;
    for (const run of Array.isArray(data.check_runs) ? (data.check_runs as unknown[]) : []) {
      const r = run as {
        id?: unknown;
        name?: unknown;
        external_id?: unknown;
        started_at?: unknown;
      };
      const at = typeof r.started_at === 'string' ? Date.parse(r.started_at) : Number.NaN;
      if (
        typeof r.id === 'number' &&
        r.name === name &&
        r.external_id === externalId &&
        at >= since &&
        (found === undefined || at > found.at)
      ) {
        found = { id: r.id, at };
      }
    }
    return found?.id;
  }

  async updateCheckRun(
    token: string,
    repo: { owner: string; name: string },
    checkRunId: number,
    update: CheckRunUpdate,
  ): Promise<void> {
    await this.#request(
      'PATCH',
      `${repoPath(repo)}/check-runs/${String(checkRunId)}`,
      `Bearer ${token}`,
      checkBody(update),
    );
  }

  /**
   * Posts one review with all of a push's inline comments (FR-APP-06: one content-creating call
   * per push, not one per finding). Returns the review's ID.
   */
  async createReview(
    token: string,
    repo: { owner: string; name: string },
    pullNumber: number,
    review: { commitId: string; body: string; comments: readonly ReviewComment[] },
  ): Promise<number> {
    const data = (await this.#request(
      'POST',
      `${repoPath(repo)}/pulls/${String(pullNumber)}/reviews`,
      `Bearer ${token}`,
      {
        commit_id: review.commitId,
        event: 'COMMENT',
        body: truncate(review.body, COMMENT_LIMIT),
        comments: review.comments.map((comment) => ({
          path: comment.path,
          body: truncate(comment.body, COMMENT_LIMIT),
          ...(comment.line === undefined
            ? { subject_type: 'file' }
            : { line: comment.line, side: 'RIGHT' }),
        })),
      },
    )) as { id?: unknown };
    if (typeof data.id !== 'number') {
      throw apiError('POST reviews', 'no review ID in the response');
    }
    return data.id;
  }

  /** The comments of one review (at most 100, which is more than Kawal posts per review). */
  async reviewComments(
    token: string,
    repo: { owner: string; name: string },
    pullNumber: number,
    reviewId: number,
  ): Promise<{ id: number; body: string }[]> {
    const data = await this.#request(
      'GET',
      `${repoPath(repo)}/pulls/${String(pullNumber)}/reviews/${String(reviewId)}/comments?per_page=100`,
      `Bearer ${token}`,
    );
    return (Array.isArray(data) ? data : []).flatMap((item: unknown) => {
      const { id, body } = item as { id?: unknown; body?: unknown };
      return typeof id === 'number' && typeof body === 'string' ? [{ id, body }] : [];
    });
  }

  async updateReviewComment(
    token: string,
    repo: { owner: string; name: string },
    commentId: number,
    body: string,
  ): Promise<void> {
    await this.#request(
      'PATCH',
      `${repoPath(repo)}/pulls/comments/${String(commentId)}`,
      `Bearer ${token}`,
      { body: truncate(body, COMMENT_LIMIT) },
    );
  }

  /** Posts a comment on the pull request's conversation. Returns its ID. */
  async createIssueComment(
    token: string,
    repo: { owner: string; name: string },
    issueNumber: number,
    body: string,
  ): Promise<number> {
    const data = (await this.#request(
      'POST',
      `${repoPath(repo)}/issues/${String(issueNumber)}/comments`,
      `Bearer ${token}`,
      { body: truncate(body, COMMENT_LIMIT) },
    )) as { id?: unknown };
    if (typeof data.id !== 'number') {
      throw apiError('POST comments', 'no comment ID in the response');
    }
    return data.id;
  }

  /**
   * Adds a reaction to a conversation comment. GitHub answers 201 when it was added and 200 when
   * the same reaction by this App already existed; both are success.
   */
  async createIssueCommentReaction(
    token: string,
    repo: { owner: string; name: string },
    commentId: number,
    content: ReactionContent,
  ): Promise<void> {
    await this.#request(
      'POST',
      `${repoPath(repo)}/issues/comments/${String(commentId)}/reactions`,
      `Bearer ${token}`,
      { content },
    );
  }

  /** Edits a conversation comment. Returns false when it no longer exists (someone deleted it). */
  async updateIssueComment(
    token: string,
    repo: { owner: string; name: string },
    commentId: number,
    body: string,
  ): Promise<boolean> {
    try {
      await this.#request(
        'PATCH',
        `${repoPath(repo)}/issues/comments/${String(commentId)}`,
        `Bearer ${token}`,
        { body: truncate(body, COMMENT_LIMIT) },
      );
      return true;
    } catch (error) {
      if (error instanceof KawalError && error.message.includes('status 404')) {
        return false;
      }
      throw error;
    }
  }

  /**
   * A user's role on a repository, checked at command time (FR-APP-12): `admin`, `maintain`,
   * `write`, `triage`, `read`, or `none`.
   */
  async repositoryRole(
    token: string,
    repo: { owner: string; name: string },
    user: string,
  ): Promise<string> {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(user)) {
      return 'none';
    }
    const data = (await this.#request(
      'GET',
      `${repoPath(repo)}/collaborators/${encodeURIComponent(user)}/permission`,
      `Bearer ${token}`,
    )) as { permission?: unknown; role_name?: unknown };
    const role = typeof data.role_name === 'string' ? data.role_name : data.permission;
    return typeof role === 'string' ? role : 'none';
  }

  /** The parts of a pull request Kawal needs to scan it, as GitHub has it now. */
  async pullRequest(
    token: string,
    repo: { owner: string; name: string },
    pullNumber: number,
  ): Promise<PullRequestInfo> {
    const data = await this.#request(
      'GET',
      `${repoPath(repo)}/pulls/${String(pullNumber)}`,
      `Bearer ${token}`,
    );
    const pr = toPullRequestInfo(data);
    if (pr === undefined) {
      throw apiError('GET pulls/{id}', 'an unexpected response');
    }
    return pr;
  }

  /**
   * The GitHub accounts that are `author` or `committer` of a commit in a pull request, in lower
   * case, sorted, without duplicates (FR-PR-10). A commit with no linked account (`author` or
   * `committer` is an empty object or null) contributes nobody. GitHub lists at most 250 commits
   * for a pull request: `truncated` is true when the listing reached that limit, so some commits
   * may be missing. An API error is thrown, not read as "no one".
   */
  async pullRequestCommitLogins(
    token: string,
    repo: { owner: string; name: string },
    pullNumber: number,
  ): Promise<{ logins: string[]; truncated: boolean }> {
    const logins = new Set<string>();
    let commits = 0;
    for (let page = 1; page <= PULL_COMMIT_PAGES; page++) {
      const data = await this.#request(
        'GET',
        `${repoPath(repo)}/pulls/${String(pullNumber)}/commits?per_page=100&page=${String(page)}`,
        `Bearer ${token}`,
      );
      if (!Array.isArray(data)) {
        throw apiError('GET pulls/{id}/commits', 'an unexpected response');
      }
      for (const item of data as { author?: unknown; committer?: unknown }[]) {
        commits++;
        for (const account of [item.author, item.committer]) {
          const login = (account as { login?: unknown } | null | undefined)?.login;
          if (typeof login === 'string' && login !== '') {
            logins.add(login.toLowerCase());
          }
        }
      }
      if (data.length < 100) {
        break;
      }
    }
    return { logins: [...logins].toSorted(), truncated: commits >= PULL_COMMITS_LIMIT };
  }

  /** The App's installations, with whether each is suspended (up to 1,000). */
  async installations(): Promise<{ id: number; suspended: boolean }[]> {
    const found: { id: number; suspended: boolean }[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await this.#request(
        'GET',
        `/app/installations?per_page=100&page=${String(page)}`,
        `Bearer ${this.appJwt()}`,
      );
      const items = Array.isArray(data) ? (data as { id?: unknown; suspended_at?: unknown }[]) : [];
      for (const item of items) {
        if (typeof item.id === 'number') {
          found.push({ id: item.id, suspended: typeof item.suspended_at === 'string' });
        }
      }
      if (items.length < 100) {
        break;
      }
    }
    return found;
  }

  /** The repositories an installation token can reach (up to 1,000). */
  async installationRepositories(
    token: string,
  ): Promise<{ id: number; owner: string; name: string }[]> {
    const found: { id: number; owner: string; name: string }[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = (await this.#request(
        'GET',
        `/installation/repositories?per_page=100&page=${String(page)}`,
        `Bearer ${token}`,
      )) as { repositories?: { id?: unknown; name?: unknown; owner?: { login?: unknown } }[] };
      const items = data.repositories ?? [];
      for (const item of items) {
        if (
          typeof item.id === 'number' &&
          typeof item.name === 'string' &&
          typeof item.owner?.login === 'string'
        ) {
          found.push({ id: item.id, owner: item.owner.login, name: item.name });
        }
      }
      if (items.length < 100) {
        break;
      }
    }
    return found;
  }

  /** A repository's open pull requests (up to 1,000), as Kawal uses them. */
  async openPullRequests(
    token: string,
    repo: { owner: string; name: string },
  ): Promise<PullRequestInfo[]> {
    const found: PullRequestInfo[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await this.#request(
        'GET',
        `${repoPath(repo)}/pulls?state=open&per_page=100&page=${String(page)}`,
        `Bearer ${token}`,
      );
      const items = Array.isArray(data) ? (data as unknown[]) : [];
      for (const item of items) {
        const pr = toPullRequestInfo(item);
        if (pr !== undefined) {
          found.push(pr);
        }
      }
      if (items.length < 100) {
        break;
      }
    }
    return found;
  }

  /** The repository's size as GitHub reports it, in kilobytes (checked before a fetch). */
  async repositorySizeKb(token: string, repo: { owner: string; name: string }): Promise<number> {
    const data = (await this.#request('GET', repoPath(repo), `Bearer ${token}`)) as {
      size?: unknown;
    };
    if (typeof data.size !== 'number') {
      throw apiError('GET repos/{owner}/{repo}', 'no size in the response');
    }
    return data.size;
  }

  /** Replies in the thread of a review comment. Returns the reply's ID. */
  async replyToReviewComment(
    token: string,
    repo: { owner: string; name: string },
    pullNumber: number,
    commentId: number,
    body: string,
  ): Promise<number> {
    const data = (await this.#request(
      'POST',
      `${repoPath(repo)}/pulls/${String(pullNumber)}/comments/${String(commentId)}/replies`,
      `Bearer ${token}`,
      { body: truncate(body, COMMENT_LIMIT) },
    )) as { id?: unknown };
    if (typeof data.id !== 'number') {
      throw apiError('POST replies', 'no comment ID in the response');
    }
    return data.id;
  }

  /** The pull request's review threads (up to 500), with their state and first comment. */
  async reviewThreads(
    token: string,
    repo: { owner: string; name: string },
    pullNumber: number,
  ): Promise<ReviewThread[]> {
    repoPath(repo); // validates the names
    const threads: ReviewThread[] = [];
    let after: string | null = null;
    for (let page = 0; page < 5; page++) {
      const data = (await this.#graphql(
        token,
        `query($owner: String!, $name: String!, $number: Int!, $after: String) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $number) {
              reviewThreads(first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes { id isResolved comments(first: 1) { nodes { databaseId } } }
              }
            }
          }
        }`,
        { owner: repo.owner, name: repo.name, number: pullNumber, after },
      )) as {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
              nodes?: {
                id?: unknown;
                isResolved?: unknown;
                comments?: { nodes?: { databaseId?: unknown }[] };
              }[];
            };
          } | null;
        } | null;
      };
      const connection = data.repository?.pullRequest?.reviewThreads;
      for (const node of connection?.nodes ?? []) {
        const first = node.comments?.nodes?.[0]?.databaseId;
        if (typeof node.id === 'string') {
          threads.push({
            id: node.id,
            resolved: node.isResolved === true,
            firstCommentId: typeof first === 'number' ? first : undefined,
          });
        }
      }
      if (connection?.pageInfo?.hasNextPage !== true) {
        break;
      }
      after = connection.pageInfo.endCursor ?? null;
    }
    return threads;
  }

  /** Resolves a review thread, or reopens it with `resolved: false`. */
  async setThreadResolved(token: string, threadId: string, resolved: boolean): Promise<void> {
    const mutation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
    await this.#graphql(
      token,
      `mutation($id: ID!) { ${mutation}(input: { threadId: $id }) { thread { id } } }`,
      { id: threadId },
    );
  }

  /**
   * A GraphQL call: `<api>/graphql` on github.com, `https://<host>/api/graphql` on GHES. GraphQL
   * reports errors in a 200 response, so those are failures too.
   */
  async #graphql(
    token: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<unknown> {
    const route = this.#options.apiUrl.endsWith('/api/v3') ? '/../graphql' : '/graphql';
    const data = (await this.#request('POST', route, `Bearer ${token}`, { query, variables })) as {
      data?: unknown;
      errors?: unknown;
    };
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      const type = (data.errors[0] as { type?: unknown }).type;
      throw apiError('POST graphql', `error ${typeof type === 'string' ? type : 'returned'}`);
    }
    return data.data ?? {};
  }

  /**
   * One REST call, retried when that is safe (FR-APP-06):
   * - GitHub's rate limits (429, or 403 with `retry-after` or no requests left) didn't process the
   *   request, so any request waits as GitHub asks (at most a minute) and is sent again;
   * - a brief outage (502, 503, 504) or a network error is retried with a growing pause, but only
   *   for requests that are safe to repeat: reads, edits, deletions, token requests, and GraphQL.
   *   A request that creates something (a comment, a check run) may have gone through, and
   *   repeating it would post it twice.
   * - an update to a check run that answers 404 is retried the same way: right after Kawal creates a
   *   check run, GitHub can still answer "not found" for it for a moment (seen in production, a
   *   second after the create), and failing there left the check queued for good.
   * At most `MAX_TRIES` tries in all.
   */
  async #request(
    method: string,
    route: string,
    authorization: string,
    body?: unknown,
  ): Promise<unknown> {
    const label = `${method} ${route.replace(/\/[0-9]+/g, '/{id}')}`;
    const repeatable =
      method !== 'POST' || route.endsWith('/access_tokens') || route.endsWith('graphql');
    for (let attempt = 1; ; attempt++) {
      const last = attempt >= MAX_TRIES;
      let response: Response;
      try {
        response = await this.#fetch(`${this.#options.apiUrl}${route}`, {
          method,
          headers: {
            accept: 'application/vnd.github+json',
            authorization,
            'user-agent': 'kawal',
            'x-github-api-version': '2022-11-28',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        if (repeatable && !last) {
          await this.#sleep(backoff(attempt));
          continue;
        }
        throw apiError(label, 'network error', error);
      }
      if (response.ok) {
        return response.status === 204 ? {} : ((await response.json()) as unknown);
      }
      const wait = this.#rateLimitWait(response);
      if (wait !== undefined && !last) {
        await this.#sleep(wait);
        continue;
      }
      const checkRunNotYetVisible =
        response.status === 404 && method === 'PATCH' && /\/check-runs\/[0-9]+$/.test(route);
      if (
        repeatable &&
        !last &&
        ([502, 503, 504].includes(response.status) || checkRunNotYetVisible)
      ) {
        await this.#sleep(backoff(attempt));
        continue;
      }
      throw apiError(
        label,
        wait === undefined
          ? `status ${String(response.status)}`
          : `status ${String(response.status)} (rate limited)`,
      );
    }
  }

  /**
   * How long GitHub asks to wait, in milliseconds, when a response is a rate limit; undefined
   * when it isn't (a 403 for a missing permission is not retried).
   */
  #rateLimitWait(response: Response): number | undefined {
    if (response.status !== 429 && response.status !== 403) {
      return undefined;
    }
    const retryAfter = Number(response.headers.get('retry-after') ?? '');
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      return Math.min(retryAfter * 1000, MAX_WAIT_MS);
    }
    if (response.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(response.headers.get('x-ratelimit-reset') ?? '');
      const seconds = Number.isFinite(reset) ? reset - Math.floor(this.#options.now()) : 60;
      return Math.min(Math.max(seconds, 1) * 1000, MAX_WAIT_MS);
    }
    return response.status === 429 ? MAX_WAIT_MS : undefined;
  }
}

function checkBody(update: CheckRunUpdate): Record<string, unknown> {
  if ((update.actions?.length ?? 0) > 3) {
    throw new KawalError('GITHUB_INPUT_INVALID', 'A check run takes at most 3 actions.');
  }
  if ((update.output?.annotations?.length ?? 0) > ANNOTATIONS_PER_REQUEST) {
    throw new KawalError(
      'GITHUB_INPUT_INVALID',
      `A check run request takes at most ${String(ANNOTATIONS_PER_REQUEST)} annotations.`,
    );
  }
  return {
    ...(update.status === undefined ? {} : { status: update.status }),
    ...(update.conclusion === undefined ? {} : { conclusion: update.conclusion }),
    ...(update.externalId === undefined ? {} : { external_id: update.externalId }),
    ...(update.actions === undefined
      ? {}
      : {
          actions: update.actions.map((action) => ({
            label: action.label.slice(0, 20),
            description: action.description.slice(0, 40),
            identifier: action.identifier.slice(0, 20),
          })),
        }),
    ...(update.output === undefined
      ? {}
      : {
          output: {
            title: truncate(update.output.title, 255),
            summary: truncate(update.output.summary, CHECK_SUMMARY_LIMIT),
            ...(update.output.annotations === undefined
              ? {}
              : {
                  annotations: update.output.annotations.map((a) => ({
                    path: a.path,
                    start_line: a.startLine,
                    end_line: a.endLine,
                    annotation_level: a.level,
                    title: truncate(a.title, 255),
                    message: truncate(a.message, 60_000),
                    ...(a.details === undefined
                      ? {}
                      : { raw_details: truncate(a.details, 60_000) }),
                  })),
                }),
          },
        }),
  };
}

/** Cuts `text` to `limit` characters, saying so at the end (FR-APP-07). */
export function truncate(text: string, limit: number): string {
  const note = '\n\n… (truncated)';
  return text.length <= limit ? text : `${text.slice(0, limit - note.length)}${note}`;
}

function repoPath(repo: { owner: string; name: string }): string {
  const part = /^[A-Za-z0-9_.-]+$/;
  // `.` and `..` would change the route.
  const valid = (value: string) => part.test(value) && !/^\.+$/.test(value);
  if (!valid(repo.owner) || !valid(repo.name)) {
    throw new KawalError(
      'GITHUB_INPUT_INVALID',
      'Repository owner or name has unexpected characters.',
    );
  }
  return `/repos/${repo.owner}/${repo.name}`;
}

function apiError(label: string, reason: string, cause?: unknown): KawalError {
  return new KawalError('GITHUB_API_FAILED', `GitHub ${label}: ${reason}.`, { cause });
}

/** GitHub lists at most 250 commits of a pull request: three pages of 100. */
const PULL_COMMITS_LIMIT = 250;
const PULL_COMMIT_PAGES = 3;

/** Pages of 100 read at most per listing. */
const MAX_PAGES = 10;

/**
 * The most items a paged listing returns (`MAX_PAGES` pages of 100). A listing this long may have
 * been cut, so a caller that concludes something from what is *missing* must not trust it.
 */
export const LISTING_LIMIT = MAX_PAGES * 100;

/** A pull request from the REST API, or undefined when the response isn't one. */
function toPullRequestInfo(value: unknown): PullRequestInfo | undefined {
  const data = value as {
    number?: unknown;
    state?: unknown;
    draft?: unknown;
    author_association?: unknown;
    user?: { login?: unknown } | null;
    head?: { sha?: unknown; repo?: { id?: unknown } | null };
    base?: { sha?: unknown; repo?: { id?: unknown } };
    title?: unknown;
    body?: unknown;
  } | null;
  const head = data?.head;
  const base = data?.base;
  if (
    typeof data?.number !== 'number' ||
    typeof head?.sha !== 'string' ||
    typeof base?.sha !== 'string' ||
    typeof base.repo?.id !== 'number'
  ) {
    return undefined;
  }
  return {
    number: data.number,
    open: data.state === 'open',
    draft: data.draft === true,
    authorAssociation:
      typeof data.author_association === 'string' ? data.author_association : 'NONE',
    author: typeof data.user?.login === 'string' ? data.user.login : '',
    headSha: head.sha,
    headRepoId: typeof head.repo?.id === 'number' ? head.repo.id : undefined,
    baseSha: base.sha,
    baseRepoId: base.repo.id,
    ...(typeof data.title === 'string' ? { title: data.title } : {}),
    ...(typeof data.body === 'string' ? { body: data.body.slice(0, 20_000) } : {}),
  };
}
