import { spawn } from 'node:child_process';

import { KawalError } from '@kawal/core';

/**
 * How much history to fetch, in turn, until the pull request's base and head have a merge base in
 * reach. 2147483647 is Git's "everything".
 */
const HISTORY_DEPTHS = [50, 500, 2_147_483_647] as const;

/** A fetch that makes no progress for this long is stopped. */
const FETCH_TIMEOUT_MS = 10 * 60_000;

/**
 * The fetch stage for one pull request (ARCHITECTURE §14.1): a fresh repository in `dir` holding
 * the PR head and its base, with the head checked out. The read-only token goes to git as an HTTP
 * header through the environment, never in the URL or the command line, and nothing from the
 * repository runs: the repository is new, so it has no hooks and no config of its own, and git
 * gets no filters, so LFS and other smudge commands don't run.
 */
export async function fetchPullRequest(input: {
  readonly dir: string;
  readonly cloneUrl: string;
  /** Undefined for public repositories served without authentication (tests). */
  readonly token: string | undefined;
  readonly headSha: string;
  readonly baseSha: string;
  readonly env: Record<string, string>;
}): Promise<{ depth: number }> {
  for (const sha of [input.headSha, input.baseSha]) {
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha)) {
      throw new KawalError('FETCH_INPUT_INVALID', 'The pull request has an unexpected commit ID.');
    }
  }
  const auth =
    input.token === undefined
      ? {}
      : {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.extraHeader',
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${input.token}`).toString('base64')}`,
        };
  const env = {
    ...input.env,
    ...auth,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  await git(input.dir, ['init', '-q', input.dir], env);
  // Both commits by ID. Only as much history as the CLI needs to find their merge base: a pull
  // request is usually within a few dozen commits of its base, so this is far less to download
  // here and to upload to a scan VM than the whole history (ADR-013). If the merge base is not in
  // reach, the history is deepened, in the end completely.
  let used: number = HISTORY_DEPTHS[0];
  for (const depth of HISTORY_DEPTHS) {
    used = depth;
    await git(
      input.dir,
      [
        // No background maintenance: after a fetch git may start `gc` or `maintenance` on its own,
        // which writes into .git while the checkout is being deleted (ENOTEMPTY on removal).
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        '-C',
        input.dir,
        'fetch',
        '-q',
        '--no-tags',
        '--no-recurse-submodules',
        `--depth=${String(depth)}`,
        '--end-of-options',
        input.cloneUrl,
        input.headSha,
        input.baseSha,
      ],
      env,
    );
    if (await hasMergeBase(input.dir, input.baseSha, input.headSha, env)) {
      break;
    }
  }
  await git(
    input.dir,
    ['-C', input.dir, '-c', 'core.symlinks=false', 'checkout', '-q', '--detach', input.headSha],
    env,
  );
  // The depth that reached the merge base, so a scan VM can fetch the same history (SEC-26).
  return { depth: used };
}

function git(dir: string, args: readonly string[], env: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.fsmonitor=false', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env,
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-2000);
    });
    const timer = setTimeout(() => {
      child.kill();
    }, FETCH_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new KawalError('FETCH_FAILED', 'Could not run git.', { cause: error }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        // git's message, without anything that looks like a credential.
        const message = stderr.replace(/(authorization|token)[^\n]*/gi, '$1 [hidden]').trim();
        reject(
          new KawalError(
            'FETCH_FAILED',
            `git ${args.find((a) => !a.startsWith('-') && a !== dir) ?? ''} failed: ${message || `exit ${String(code)}`}`,
          ),
        );
      }
    });
  });
}

/** Whether the two commits have a merge base in the history fetched so far. */
async function hasMergeBase(
  dir: string,
  baseSha: string,
  headSha: string,
  env: Record<string, string>,
): Promise<boolean> {
  try {
    await git(dir, ['-C', dir, 'merge-base', '--end-of-options', baseSha, headSha], env);
    return true;
  } catch {
    return false;
  }
}
