import { KawalError } from '@kawal/core';
import type { GitHubApp } from '@kawal/github';
import type { ServiceState } from '@kawal/state';

import { parseCommand } from './commands.ts';

/** What the acknowledgement needs: a token source, the suspension flag, a log line. */
export interface AcknowledgeDeps {
  readonly github: Pick<GitHubApp, 'installationToken' | 'createIssueCommentReaction'>;
  readonly state: Pick<ServiceState, 'isSuspended'>;
  readonly log: (line: string) => void;
}

interface CommentPayload {
  readonly action?: unknown;
  readonly installation?: { readonly id?: unknown };
  readonly repository?: {
    readonly id?: unknown;
    readonly name?: unknown;
    readonly owner?: { readonly login?: unknown };
  };
  readonly issue?: { readonly pull_request?: unknown };
  readonly comment?: {
    readonly id?: unknown;
    readonly body?: unknown;
    readonly user?: { readonly type?: unknown };
  };
}

/**
 * Answers a `/kawal` comment with an 👀 reaction the moment its delivery is accepted, so the person
 * sees Kawal got it while the worker may still be busy (FR-APP-12). It runs in the webhook
 * process, outside the worker: it mints a token for this one repository with only
 * `pull_requests: write`, makes one call, and writes nothing to the database. Every failure is
 * caught and logged with the HTTP status only (GitHub may refuse it: the App has no Issues
 * permission, docs/notes/2026-12-04-comment-reactions.md). It is never awaited by the request.
 */
export function createAcknowledger(
  deps: AcknowledgeDeps,
): (event: string, payload: string) => void {
  return (event, payload) => {
    void acknowledge(deps, event, payload).catch((error: unknown) => {
      // The message of a KawalError holds the status, never a token or text from a person.
      deps.log(
        `acknowledge: the 👀 reaction failed (${error instanceof KawalError ? error.message : 'unexpected error'})`,
      );
    });
  };
}

async function acknowledge(deps: AcknowledgeDeps, event: string, payload: string): Promise<void> {
  if (event !== 'issue_comment') {
    return;
  }
  const data = JSON.parse(payload) as CommentPayload;
  const installationId = data.installation?.id;
  const repositoryId = data.repository?.id;
  const owner = data.repository?.owner?.login;
  const name = data.repository?.name;
  const comment = data.comment;
  if (
    data.action !== 'created' ||
    data.issue?.pull_request === undefined ||
    comment === undefined ||
    typeof comment.id !== 'number' ||
    typeof comment.body !== 'string' ||
    comment.user?.type === 'Bot' ||
    typeof installationId !== 'number' ||
    typeof repositoryId !== 'number' ||
    typeof owner !== 'string' ||
    typeof name !== 'string' ||
    parseCommand(comment.body) === undefined ||
    deps.state.isSuspended(installationId)
  ) {
    return;
  }
  const { token } = await deps.github.installationToken(installationId, [repositoryId], {
    pull_requests: 'write',
  });
  await deps.github.createIssueCommentReaction(token, { owner, name }, comment.id, 'eyes');
}
