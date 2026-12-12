import { spawn } from 'node:child_process';

import { KawalError } from '@kawal/core';

/** A pull request's diff stays far below this; a larger one gets file-level comments only. */
const MAX_DIFF_BYTES = 64 * 1024 * 1024;

/**
 * The lines GitHub lets a review comment on, per file: the new side of each diff hunk between the
 * merge base and the head, context lines included (GitHub's default three). A file that isn't in
 * the map isn't part of the diff.
 */
export async function commentableLines(
  dir: string,
  mergeBase: string,
  head: string,
  env: Record<string, string>,
): Promise<Map<string, [number, number][]>> {
  const output = await git(
    dir,
    [
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.quotePath=false',
      'diff',
      '-U3',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--end-of-options',
      mergeBase,
      head,
      '--',
    ],
    env,
  );
  const lines = new Map<string, [number, number][]>();
  let file: string | undefined;
  for (const line of output.split('\n')) {
    if (line.startsWith('+++ ')) {
      // `+++ b/<path>`, or `+++ /dev/null` for a deleted file. A quoted path (odd characters) is skipped.
      file = line.startsWith('+++ b/') ? line.slice(6) : undefined;
      if (file !== undefined && !lines.has(file)) {
        lines.set(file, []);
      }
      continue;
    }
    const hunk = /^@@ -[0-9]+(?:,[0-9]+)? \+([0-9]+)(?:,([0-9]+))? @@/.exec(line);
    if (hunk !== null && file !== undefined) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (count > 0) {
        lines.get(file)?.push([start, start + count - 1]);
      }
    }
  }
  return lines;
}

function git(dir: string, args: readonly string[], env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', dir, ...args], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_DIFF_BYTES) {
        child.kill();
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', (error) => {
      reject(new KawalError('DIFF_FAILED', 'Could not run git.', { cause: error }));
    });
    child.on('close', (code) => {
      if (code === 0 && size <= MAX_DIFF_BYTES) {
        resolve(Buffer.concat(chunks).toString('utf8'));
      } else {
        reject(new KawalError('DIFF_FAILED', `git diff failed (exit ${String(code)}).`));
      }
    });
  });
}
