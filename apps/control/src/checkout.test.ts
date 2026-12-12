import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchPullRequest } from './checkout.ts';
import { childEnv } from './config.ts';

let work: string;
beforeEach(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'kawal-checkout-'));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const git = (cwd: string, args: string[], input?: string): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    ...(input === undefined ? {} : { input }),
  }).trim();

/**
 * A "GitHub" repository with `total` commits on main and a pull request of two commits forked
 * from the commit `forkAt` (1 is the oldest). Returns the commit IDs.
 */
function repository(
  total: number,
  forkAt: number,
): { head: string; base: string; fork: string; origin: string } {
  const origin = path.join(work, 'origin.git');
  git(work, ['init', '-q', '--bare', origin]);
  git(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  const lines: string[] = [];
  const commit = (ref: string, mark: number, parent: number | undefined, file: string) => {
    lines.push(
      `commit refs/heads/${ref}`,
      `mark :${String(mark)}`,
      'committer T <t@example.invalid> 1700000000 +0000',
      'data 1',
      'c',
      ...(parent === undefined ? [] : [`from :${String(parent)}`]),
      `M 100644 inline ${file}`,
      'data 2',
      String(mark).slice(0, 2).padEnd(2, ' '),
      '',
    );
  };
  for (let i = 1; i <= total; i++) {
    commit('main', i, i === 1 ? undefined : i - 1, 'a.txt');
  }
  commit('pr', total + 1, forkAt, 'b.txt');
  commit('pr', total + 2, total + 1, 'b.txt');
  git(origin, ['fast-import', '--quiet'], `${lines.join('\n')}\n`);
  return {
    origin,
    head: git(origin, ['rev-parse', 'pr']),
    base: git(origin, ['rev-parse', 'main']),
    fork: git(origin, ['rev-parse', `main~${String(total - forkAt)}`]),
  };
}

const fetched = async (repo: ReturnType<typeof repository>) => {
  const dir = path.join(work, 'checkout');
  await mkdir(dir);
  await fetchPullRequest({
    dir,
    cloneUrl: pathToFileURL(repo.origin).href,
    token: undefined,
    headSha: repo.head,
    baseSha: repo.base,
    env: childEnv(process.env),
  });
  return {
    mergeBase: git(dir, ['merge-base', repo.base, repo.head]),
    commits: Number(git(dir, ['rev-list', '--count', repo.head, repo.base])),
    checkedOut: git(dir, ['rev-parse', 'HEAD']),
  };
};

// Each test builds a repository and runs several git fetches; under a loaded machine that is slow.
vi.setConfig({ testTimeout: 60_000 });

describe('ADR-013: fetching only the history a pull request needs', () => {
  it('fetches a shallow history when the pull request is near its base', async () => {
    const repo = repository(300, 300); // forked from the tip of main
    const result = await fetched(repo);
    expect(result.mergeBase).toBe(repo.fork);
    expect(result.checkedOut).toBe(repo.head);
    expect(result.commits).toBeLessThan(120); // not the 302 commits of the whole history
  });

  it('deepens the history when the pull request was forked long ago', async () => {
    const repo = repository(700, 100); // forked 600 commits behind main
    const result = await fetched(repo);
    expect(result.mergeBase).toBe(repo.fork);
    expect(result.checkedOut).toBe(repo.head);
    expect(result.commits).toBeGreaterThan(600);
  });

  it('copes with a history shorter than the first depth', async () => {
    const repo = repository(5, 3);
    expect((await fetched(repo)).mergeBase).toBe(repo.fork);
  });
});
