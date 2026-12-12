# @kawal/github

GitHub App client: webhook signatures, App JWT, installation tokens, and check runs (control plane).

|           |                                                                                          |
| --------- | ---------------------------------------------------------------------------------------- |
| Location  | `packages/github`                                                                        |
| Kind      | package                                                                                  |
| Status    | In progress: App auth, tokens, and check runs done; reviews, comments, rate limits to do |
| Milestone | M6a (started early)                                                                      |

## Requirements covered

| ID        | Status  | Tests                                                   |
| --------- | ------- | ------------------------------------------------------- |
| FR-APP-01 | Partial | `src/client.test.ts` (webhook signature check)          |
| FR-APP-03 | Partial | `src/client.test.ts` (check runs created and completed) |
| FR-APP-07 | Partial | `src/client.test.ts` (title and summary truncated)      |

## Public API

- `verifyWebhookSignature(secret, body, header)`: whether `X-Hub-Signature-256` is GitHub's
  HMAC-SHA256 of the raw body, compared in constant time. No secret, a missing header, or the old
  SHA-1 format is a mismatch.
- `GitHubApp`, `GitHubAppOptions`: a minimal client over `fetch`, with only the calls Kawal makes.
  The clock and `fetch` are injected.
  - `appJwt()`: the App's RS256 JWT, valid for 9 minutes from 1 minute ago (GitHub accepts 10).
  - `installationToken(installationId, repositoryIds, permissions)`, `InstallationToken`: a 1-hour
    token limited to those repositories and permissions (least privilege per use).
  - `revokeToken(token)`.
  - `createCheckRun(token, repo, headSha, name, update)`, `updateCheckRun(token, repo, id, update)`,
    `CheckRunUpdate`, `CheckConclusion`: the check run lifecycle. Titles are cut at 255 characters
    and summaries at `CHECK_SUMMARY_LIMIT` (65,535), saying so.
  - Failed calls throw `GITHUB_API_FAILED` with the method, route, and status, never a token.
  - Requests are retried when that is safe (FR-APP-06): rate limits (429, or 403 with
    `retry-after` or no requests left) are waited out as GitHub asks, up to a minute; outages (502,
    503, 504) and network errors are retried after 1 s and 2 s for requests safe to repeat (reads,
    edits, tokens, GraphQL), never for ones that create something. Three tries at most. Waiting is
    injectable (`sleep`).
  - `repositorySizeKb(token, repo)`: the repository's size, checked before a fetch.
  - `installations()`, `installationRepositories(token)`, `openPullRequests(token, repo)`: what
    the reconciler lists (pages of 100, at most 1,000 each). `installationToken` with no
    repositories reaches every repository of the installation.
    Owner and repository names must be plain GitHub names, so a crafted name can't change the route.
- `createReview(token, repo, pull, { commitId, body, comments })`, `ReviewComment`: one review
  with all of a push's inline comments, on a line (`side: RIGHT`) or on a whole file.
  `reviewComments(...)` lists a review's comments; `updateReviewComment(...)` edits one.
- `createIssueComment(...)`, `updateIssueComment(...)`: the pull request's conversation comment;
  editing returns false when the comment was deleted. Bodies are cut at `COMMENT_LIMIT`.
- `createIssueCommentReaction(token, repo, commentId, content)`, `ReactionContent`: adds a reaction
  to a conversation comment; 200 (already there) and 201 (added) both succeed.
- `repositoryRole(token, repo, user)`: the user's role on the repository (`admin`, `maintain`,
  `write`, `triage`, `read`, `none`), for command authorization; an odd user name is `none`.
- `pullRequest(token, repo, number)`, `PullRequestInfo`: a pull request's current head, base,
  author, and state.
- `pullRequestCommitLogins(token, repo, number)`: lower-case logins of the authors and committers of
  a pull request's commits (FR-PR-10), paged; `truncated` when GitHub's 250-commit limit was reached.
  An API error is thrown (note).
- Check runs also take `externalId` (Kawal's reference, returned in check run events),
  `actions` (`CheckAction`: up to 3 buttons; a click sends `check_run` `requested_action`), and
  `output.annotations` (`CheckAnnotation`: at most `ANNOTATIONS_PER_REQUEST` = 50 per request,
  appended by GitHub).
- `replyToReviewComment(...)`: replies in a review thread.
- `reviewThreads(token, repo, pull)`, `ReviewThread`, `setThreadResolved(token, threadId, resolved)`:
  a pull request's review threads with their state and first comment, and resolving or reopening
  one (GraphQL; `/api/graphql` on GHES). GraphQL errors are failures too.
- `truncate(text, limit)`.

## Error codes

| Code                    | Meaning                                                 |
| ----------------------- | ------------------------------------------------------- |
| `GITHUB_API_FAILED`     | A GitHub call failed (network error or non-2xx status)  |
| `GITHUB_CONFIG_INVALID` | The App ID isn't a number, or the private key isn't PEM |
| `GITHUB_INPUT_INVALID`  | A repository owner or name has unexpected characters    |

## Dependencies

- `@kawal/core`: errors.
- `node:crypto`: HMAC for webhooks, RS256 for the App JWT. No GitHub SDK: the calls are few, and
  this keeps the control plane's dependencies small.
