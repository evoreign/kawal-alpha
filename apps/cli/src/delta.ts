import { spawn } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { compareStrings, isRepoPath, KawalError } from '@kawal/core';

/**
 * Stops a repository's own git config from running a file-system monitor while Kawal reads it;
 * external diff and text-conversion drivers are turned off per command.
 */
const SAFE_GIT = ['-c', 'core.fsmonitor=false', '--no-pager'];

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** Git output for a large repository's file list stays well below this. */
const MAX_GIT_OUTPUT_BYTES = 512 * 1024 * 1024;

/** What changed since a base revision (FR-COST-01, FR-SCA-04, FR-SEC-01). */
export interface Delta {
  /** The base revision's commit, e.g. the tip of `main`: where the policy (`.kawal.yml`) is read. */
  readonly baseCommit: string;
  /** The commit the change is measured from: the merge base of the base revision and HEAD. */
  readonly mergeBase: string;
  /** Changed, added, and untracked files, as repository-relative POSIX paths, sorted. Deleted ones too. */
  readonly changed: readonly string[];
  /**
   * The lines of the new version that the change touched, per file, as `[first, last]` pairs. A
   * file that is not listed (a new or untracked file, or one git could not describe) counts as
   * changed throughout.
   */
  readonly lines: Readonly<Record<string, readonly (readonly [number, number])[]>>;
  /**
   * Files the change renamed (I3), old path to new path, sorted by new path. Both sides are in
   * `changed`. The line and patch listings above still treat a rename as a deletion and an addition.
   */
  readonly renames: readonly { readonly from: string; readonly to: string }[];
}

/**
 * The files that changed in `root` since `base`, as a pull request sees them: from the merge base
 * of `base` and HEAD to the files on disk (committed, staged, unstaged, and untracked files).
 * Fails with `DELTA_BASE_UNKNOWN` when the base or a merge base can't be found (for example in a
 * shallow clone), rather than scanning less than asked.
 */
export async function gitDelta(root: string, base: string): Promise<Delta> {
  if (base === '' || base.startsWith('-')) {
    throw new KawalError('DELTA_BASE_UNKNOWN', `"${base}" is not a valid base revision.`);
  }
  const unknown = (reason: string, cause?: unknown) =>
    new KawalError('DELTA_BASE_UNKNOWN', `Cannot compare with "${base}": ${reason}.`, { cause });
  let mergeBase: string;
  let commit: string;
  try {
    commit = (
      await git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`])
    )
      .toString('utf8')
      .trim();
    mergeBase = (await git(root, ['merge-base', '--end-of-options', commit, 'HEAD']))
      .toString('utf8')
      .trim();
  } catch (error) {
    throw unknown(
      'git could not find it, or no common commit with HEAD (in a shallow clone, fetch more history)',
      error,
    );
  }
  if (!COMMIT.test(mergeBase) || !COMMIT.test(commit)) {
    throw unknown('git returned an unexpected merge base');
  }
  const diff = await git(root, [
    'diff',
    '--name-only',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--end-of-options',
    mergeBase,
    '--',
  ]);
  const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  const changed = new Set([...splitNul(diff), ...splitNul(untracked)].filter(isRepoPath));
  const patch = await git(root, [
    '-c',
    'core.quotePath=false',
    'diff',
    '-U0',
    '--no-color',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--end-of-options',
    mergeBase,
    '--',
  ]);
  // One more, cheap pass (names only, no patch): which files were renamed. Everything else stays
  // `--no-renames`, so a renamed file still counts as changed throughout.
  const named = await git(root, [
    'diff',
    '--name-status',
    '-M',
    '-z',
    '--no-ext-diff',
    '--no-textconv',
    '--end-of-options',
    mergeBase,
    '--',
  ]);
  const untrackedSet = new Set(splitNul(untracked));
  const lines = Object.fromEntries(
    [...parseChangedLines(patch.toString('utf8'))]
      .filter(([file]) => changed.has(file) && !untrackedSet.has(file))
      .toSorted(([a], [b]) => compareStrings(a, b)),
  );
  return {
    baseCommit: commit,
    mergeBase,
    changed: [...changed].toSorted(),
    lines,
    renames: parseRenames(named).filter(({ from, to }) => changed.has(from) && changed.has(to)),
  };
}

/**
 * The renames in `git diff --name-status -M -z` output: `R<score>`, the old path, the new path.
 * A copy (`C`) is not a rename. Paths that are not repository paths are left out.
 */
export function parseRenames(output: Buffer): { from: string; to: string }[] {
  const tokens = splitNul(output);
  const renames: { from: string; to: string }[] = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i] ?? '';
    const paths = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    if (status.startsWith('R')) {
      const from = tokens[i + 1];
      const to = tokens[i + 2];
      if (from !== undefined && to !== undefined && isRepoPath(from) && isRepoPath(to)) {
        renames.push({ from, to });
      }
    }
    i += 1 + paths;
  }
  return renames.toSorted((a, b) => compareStrings(a.to, b.to));
}

/**
 * The patch of the change as a reviewer reads it: the files on disk against the merge base, with
 * `context` lines around each hunk (the review input's diff, FR-AI-04).
 */
export async function gitPatch(root: string, mergeBase: string, context: number): Promise<string> {
  const patch = await git(root, [
    '-c',
    'core.quotePath=false',
    'diff',
    `-U${String(context)}`,
    '--no-color',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--end-of-options',
    mergeBase,
    '--',
  ]);
  return patch.toString('utf8');
}

/**
 * The new-side line ranges of each file in a zero-context patch. A deletion counts as the line it
 * happened at, so the function that lost a line is still seen as changed. A file whose name git
 * quoted is left out (the caller then treats it as changed throughout).
 */
export function parseChangedLines(patch: string): Map<string, [number, number][]> {
  const found = new Map<string, [number, number][]>();
  let file: string | undefined;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.startsWith('+++ b/') ? line.slice('+++ b/'.length) : undefined;
      if (file !== undefined && !found.has(file)) {
        found.set(file, []);
      }
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk?.[1] !== undefined && file !== undefined) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      found.get(file)?.push([Math.max(start, 1), Math.max(start + count - 1, start, 1)]);
    }
  }
  return found;
}

/**
 * Writes the version of `files` at `commit` under `dir`, readable by the sandbox user, and returns
 * the files that existed there as regular files (not links or submodules), sorted.
 */
export async function writeFilesAt(
  root: string,
  commit: string,
  files: readonly string[],
  dir: string,
): Promise<string[]> {
  const contents = await readFilesAt(root, commit, files);
  await chmod(dir, 0o755);
  for (const [file, content] of contents) {
    const target = path.join(dir, ...file.split('/'));
    await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    await writeFile(target, content, { mode: 0o644 });
  }
  return [...contents.keys()];
}

/** The content of those of `files` that exist at `commit` as regular files, sorted by path. */
export async function readFilesAt(
  root: string,
  commit: string,
  files: readonly string[],
): Promise<Map<string, Buffer>> {
  const wanted = new Set(files);
  const blobs = new Map<string, string>();
  // One listing of the whole tree: no file names on the command line, so no length limit.
  for (const entry of splitNul(await git(root, ['ls-tree', '-r', '-z', '--full-tree', commit]))) {
    const match = /^(100644|100755) blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (match?.[2] !== undefined && match[3] !== undefined && wanted.has(match[3])) {
      blobs.set(match[3], match[2]);
    }
  }
  const present = [...blobs.keys()].toSorted();
  if (present.length === 0) {
    return new Map();
  }
  const contents = await catBlobs(
    root,
    present.map((file) => blobs.get(file) ?? ''),
  );
  return new Map(present.map((file, i) => [file, contents[i] ?? Buffer.alloc(0)]));
}

/** Reads blobs with one `git cat-file --batch`, in order. */
async function catBlobs(root: string, ids: readonly string[]): Promise<Buffer[]> {
  const output = await git(root, ['cat-file', '--batch'], `${ids.join('\n')}\n`);
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const id of ids) {
    const newline = output.indexOf(10, offset);
    const header = output.subarray(offset, newline).toString('utf8');
    const match = /^([0-9a-f]+) blob ([0-9]+)$/.exec(header);
    if (newline < 0 || match?.[1] !== id || match[2] === undefined) {
      throw new KawalError(
        'DELTA_GIT_FAILED',
        `git cat-file returned an unexpected header for ${id}.`,
      );
    }
    const size = Number(match[2]);
    blobs.push(output.subarray(newline + 1, newline + 1 + size));
    offset = newline + 1 + size + 1;
  }
  return blobs;
}

function splitNul(output: Buffer): string[] {
  return output
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry !== '');
}

/** Runs git in `root` without a shell and returns its standard output. */
function git(root: string, args: readonly string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...SAFE_GIT, '-C', root, ...args], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_GIT_OUTPUT_BYTES) {
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', (error) => {
      reject(
        new KawalError('DELTA_GIT_FAILED', 'Could not run git. Is it installed?', { cause: error }),
      );
    });
    child.on('close', (code) => {
      if (code === 0 && size <= MAX_GIT_OUTPUT_BYTES) {
        resolve(Buffer.concat(chunks));
      } else {
        reject(
          new KawalError('DELTA_GIT_FAILED', `git ${args[0] ?? ''} failed (exit ${String(code)}).`),
        );
      }
    });
    // A git command may exit before reading its input (EPIPE): its exit code reports any failure,
    // and the broken pipe must not crash the CLI.
    child.stdin.on('error', () => undefined);
    if (input === undefined) {
      child.stdin.end();
    } else {
      child.stdin.end(input);
    }
  });
}

/**
 * The git blob ID of every tracked file whose working-tree copy git says is unmodified (a regular
 * file, not a submodule or a conflict). Such an ID changes exactly when the content does, so the
 * structure cache can find an unchanged file without reading it. A file not in the result (changed,
 * untracked, or git could not say) is read and hashed instead. Fails soft: any git trouble yields
 * an empty map.
 */
export async function cleanBlobIds(root: string): Promise<Map<string, string>> {
  try {
    const [staged, modified] = await Promise.all([
      git(root, ['ls-files', '-s', '-z']),
      git(root, ['diff-files', '--name-only', '-z']),
    ]);
    const dirty = new Set(splitNul(modified));
    const ids = new Map<string, string>();
    for (const entry of splitNul(staged)) {
      const match = /^(100644|100755) ([0-9a-f]{40,64}) 0\t(.+)$/su.exec(entry);
      const [, , blob = '', file = ''] = match ?? [];
      if (match !== null && !dirty.has(file)) {
        ids.set(file, blob);
      }
    }
    return ids;
  } catch {
    return new Map();
  }
}
