import type { IgnoreRecord } from '@kawal/state';

import { plain } from './report.ts';
import { aiEnabledFor } from './ai-config.ts';
import { canAct, ignoreRefusal, reportingToken, rescan } from './actions.ts';
import { inAuthorScope } from './author-scope.ts';
import { contributorsOf } from './contributors.ts';
import { restoreComment } from './github-ui.ts';
import type { IssueCommentEvent } from './github-ui.ts';
import { repositoryRef } from './pull-request.ts';
import { queueRechecks, recheckNote } from './recheck.ts';
import type { WorkerDeps } from './pull-request.ts';

/** A `/kawal` command from a pull request comment (FR-PR-09). */
export type Command =
  | { readonly name: 'ignore'; readonly id: string; readonly reason: string }
  | { readonly name: 'unignore'; readonly id: string }
  | { readonly name: 'dismiss'; readonly id: string; readonly reason: string }
  | { readonly name: 'undismiss'; readonly id: string }
  | { readonly name: 'scan' }
  | { readonly name: 'rescan' }
  | { readonly name: 'review' }
  | { readonly name: 'ignores' }
  | { readonly name: 'invalid'; readonly problem: string };

const ID = /^[a-z_]+-[0-9a-f]{16}$/;
const AI_ID = /^ai-[0-9a-f]{16}$/;
const MAX_REASON = 500;

const USAGE =
  'Commands: `/kawal ignore <finding-id> <reason>`, `/kawal unignore <finding-id>`, `/kawal dismiss <ai-id> [reason]`, `/kawal undismiss <ai-id>`, `/kawal scan`, `/kawal rescan`, `/kawal review`, `/kawal ignores`.';

/**
 * The command in a comment, or undefined when the comment holds none. Only a comment whose first
 * line starts with `/kawal` is a command, so quoting one in a discussion doesn't run it.
 */
export function parseCommand(body: string): Command | undefined {
  const first = body.trimStart().split(/\r?\n/, 1)[0]?.trim() ?? '';
  const match = /^\/kawal(?:\s+(.*))?$/.exec(first);
  if (match === null) {
    return undefined;
  }
  const [name = '', ...rest] = (match[1] ?? '').split(/\s+/).filter((word) => word !== '');
  if (name === 'scan' || name === 'rescan' || name === 'review' || name === 'ignores') {
    return { name };
  }
  if (name === 'ignore' || name === 'unignore') {
    const [id = '', ...words] = rest;
    if (!ID.test(id)) {
      return {
        name: 'invalid',
        problem: `\`${plain(id || '…')}\` is not a finding ID (such as \`dep-3f9a0c1d2e4b5a6f\`).`,
      };
    }
    if (name === 'unignore') {
      return { name, id };
    }
    const reason = words.join(' ');
    if (reason.length < 3) {
      return {
        name: 'invalid',
        problem: 'An ignore needs a reason: `/kawal ignore <finding-id> <reason>`.',
      };
    }
    return { name, id, reason: reason.slice(0, MAX_REASON) };
  }
  if (name === 'dismiss' || name === 'undismiss') {
    const [id = '', ...words] = rest;
    if (!AI_ID.test(id)) {
      return {
        name: 'invalid',
        problem: `\`${plain(id || '…')}\` is not an AI item ID (such as \`ai-3f9a0c1d2e4b5a6f\`).`,
      };
    }
    return name === 'undismiss'
      ? { name, id }
      : { name, id, reason: words.join(' ').slice(0, MAX_REASON) || 'dismissed' };
  }
  return { name: 'invalid', problem: `Unknown command \`${plain(name || '…')}\`.` };
}

/**
 * Runs a command, after checking at command time that its author may (FR-APP-12), and answers on
 * the pull request. An ignore or unignore re-checks the pull request right away, so its check and
 * comments show the change.
 */
export async function handleCommand(
  deps: WorkerDeps,
  event: IssueCommentEvent,
  command: Command,
  deliveryId: string,
): Promise<void> {
  const repository = repositoryRef(event.repository);
  const repo = { owner: repository.owner, name: repository.name };
  const pullNumber = event.issue.number;
  const user = event.comment.user.login;
  const installationId = event.installation?.id ?? 0;
  const token = await reportingToken(deps, installationId, repository.id);
  const reply = (text: string) =>
    deps.github.createIssueComment(token, repo, pullNumber, `@${user} ${text}`);

  if (command.name === 'invalid') {
    await reply(`${command.problem}\n\n${USAGE}`);
    return;
  }
  if (!(await canAct(deps, token, repo, user))) {
    await reply('Kawal commands need write access to this repository.');
    return;
  }
  const pr = await deps.github.pullRequest(token, repo, pullNumber);
  if (!pr.open) {
    await reply('This pull request is closed.');
    return;
  }
  if (command.name === 'ignores') {
    deps.log(`commands: /kawal ignores on #${String(pullNumber)} by ${user}`);
    await reply(ignoreAuditBody(deps.state.ignoreHistory(repository.id)));
    return;
  }
  const ref = { repositoryId: repository.id, pullNumber };
  const again = () => rescan(deps, { installationId, repository, pr, deliveryId });
  // An ignore applies to the whole repository: other open pull requests holding this finding are
  // queued for a re-check (recheck.ts). The sentence naming them goes on the reply.
  const recheckOthers = async (fingerprint: string): Promise<string> => {
    const note = recheckNote(
      await queueRechecks(deps, {
        installationId,
        repository,
        fingerprints: [fingerprint],
        exceptPull: pullNumber,
        deliveryId,
      }),
    );
    return note === ''
      ? ''
      : `

${note}`;
  };

  if (command.name === 'dismiss' || command.name === 'undismiss') {
    // AI items never block (FR-AI-02), so the pull request's author may dismiss them too: the
    // write-access check above is the only gate, and the item has to be one the latest review showed.
    if (command.name === 'dismiss' && !deps.state.hasAiItemKey(ref, command.id)) {
      await reply(
        `\`${command.id}\` isn't an item of this pull request's latest AI review. Item IDs are shown under each item in the AI section.`,
      );
      return;
    }
    const changed =
      command.name === 'dismiss'
        ? deps.state.dismissAiItem(repository.id, command.id, {
            author: user,
            reason: command.reason,
            pullNumber,
          })
        : deps.state.undismissAiItem(repository.id, command.id, user);
    deps.log(`commands: ${user} ran ${command.name} on ${command.id} on #${String(pullNumber)}`);
    await reply(
      command.name === 'dismiss'
        ? changed
          ? `dismissed \`${command.id}\` in this repository: ${plain(command.reason)}

It stays hidden until its quoted code changes. \`/kawal undismiss ${command.id}\` undoes this.`
          : `\`${command.id}\` was already dismissed.`
        : changed
          ? `\`${command.id}\` is no longer dismissed.`
          : `\`${command.id}\` was not dismissed.`,
    );
    if (changed) {
      await again();
    }
    return;
  }

  if (command.name === 'review') {
    if (deps.ai === undefined || !aiEnabledFor(deps.ai.config, repo)) {
      await reply('The AI review is not switched on for this repository on this server.');
      return;
    }
    if (!inAuthorScope(deps.config.authors, pr.author)) {
      await reply(`Kawal isn't reviewing pull requests by ${plain(pr.author)} on this server.`);
      return;
    }
    deps.log(`commands: /kawal review on #${String(pullNumber)} by ${user}`);
    await rescan(deps, { installationId, repository, pr, deliveryId, forceAi: true });
    return;
  }

  if (command.name === 'scan' || command.name === 'rescan') {
    if (!inAuthorScope(deps.config.authors, pr.author)) {
      deps.log(
        `commands: /kawal ${command.name} on #${String(pullNumber)} refused: author not in KAWAL_AUTHORS`,
      );
      await reply(`Kawal isn't reviewing pull requests by ${plain(pr.author)} on this server.`);
      return;
    }
    if (answeredByNewerScan(deps, deliveryId, repository.id, pr)) {
      deps.log(
        `commands: /kawal ${command.name} on #${String(pullNumber)} by ${user} skipped: a scan of this commit started after the comment arrived`,
      );
      return;
    }
    deps.log(`commands: /kawal ${command.name} on #${String(pullNumber)} by ${user}`);
    await again();
    return;
  }

  const finding = deps.state.scanFinding(ref, command.id);
  if (command.name === 'ignore') {
    const refusal = ignoreRefusal(
      finding,
      user,
      finding === undefined ? new Set() : await contributorsOf(deps, token, repo, ref, pr.author),
    );
    if (refusal !== undefined || finding === undefined) {
      await reply(
        `\`${command.id}\` ${refusal ?? ''}.${finding === undefined ? " Finding IDs are shown in Kawal's comments and check." : ''}`,
      );
      return;
    }
    const added = deps.state.ignore(repository.id, finding.fingerprint, {
      author: user,
      reason: command.reason,
      pullNumber,
      tier: finding.tier,
    });
    deps.log(`commands: ${user} ignored ${command.id} on #${String(pullNumber)}`);
    const others = added ? await recheckOthers(finding.fingerprint) : '';
    await reply(
      added
        ? `ignored \`${command.id}\` in this repository: ${plain(command.reason)}\n\nIt no longer blocks, here or in other pull requests. \`/kawal unignore ${command.id}\` undoes this.${others}`
        : `\`${command.id}\` was already ignored.`,
    );
    if (!added) {
      return;
    }
  } else {
    const removed =
      finding !== undefined && deps.state.unignore(repository.id, finding.fingerprint, user);
    deps.log(`commands: ${user} unignored ${command.id} on #${String(pullNumber)}`);
    const others = removed ? await recheckOthers(finding.fingerprint) : '';
    await reply(
      removed
        ? `\`${command.id}\` is no longer ignored.${others}`
        : `\`${command.id}\` was not ignored.`,
    );
    if (!removed) {
      return;
    }
    await restoreComment(deps, token, repo, ref, finding.fingerprint);
  }
  await again();
}

/**
 * Whether a scan this pull request's current head got from a command or a button started after
 * Kawal received the comment, so the comment is already answered (three `/kawal rescan` queued
 * behind a busy worker run one scan). Both times are this service's own clock. Only those scans
 * count: they always run. The scan a push starts does not, because for a fork waiting for approval
 * it is a placeholder, and the command is the approval. A scan that failed does not count either:
 * commands are not retried, so the waiting comment is the next try. When Kawal received the comment
 * is unknown: not answered.
 */
function answeredByNewerScan(
  deps: WorkerDeps,
  deliveryId: string,
  repositoryId: number,
  pr: { readonly number: number; readonly headSha: string },
): boolean {
  const received = deps.state.deliveryReceivedAt(deliveryId);
  if (received === undefined) {
    return false;
  }
  // A rescan's key is repository, pull request, head and the ID of its delivery (actions.ts).
  const latest = deps.state.latestAnalysisStart([
    `${String(repositoryId)}:${String(pr.number)}:${pr.headSha}`,
  ]);
  return latest !== undefined && latest > received;
}

/** The most ignores listed in one comment; older ones are counted, not listed. */
const MAX_LISTED = 30;

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The ignore audit trail of a repository as a comment (FR-PR-10): who ignored which finding, why,
 * in which pull request and when, and whether it was undone. Newest first. Everything that came
 * from people is escaped.
 */
export function ignoreAuditBody(history: readonly IgnoreRecord[]): string {
  if (history.length === 0) {
    return 'nothing has been ignored in this repository.';
  }
  const active = history.filter((record) => record.revokedAt === undefined).length;
  const rows = history
    .toReversed()
    .slice(0, MAX_LISTED)
    .map((record) => {
      const status =
        record.revokedAt === undefined
          ? 'active'
          : `undone by @${plain(record.revokedBy ?? 'unknown')} on ${day(record.revokedAt)}`;
      const cells = [
        `\`${record.fingerprint.slice(0, 12)}\``,
        `@${plain(record.author)}`,
        plain(record.reason),
        `#${String(record.pullNumber)}`,
        day(record.createdAt),
        status,
      ];
      return `| ${cells.join(' | ')} |`;
    });
  const more = history.length - MAX_LISTED;
  return [
    `**Ignored findings in this repository:** ${String(history.length)} (${String(active)} active, ${String(history.length - active)} undone).`,
    '',
    '| Finding | Ignored by | Reason | Pull request | Date | Status |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    ...(more > 0
      ? ['', `Showing the newest ${String(MAX_LISTED)}; ${String(more)} older not listed.`]
      : []),
  ].join('\n');
}
