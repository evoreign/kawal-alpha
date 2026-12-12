import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { isRepoPath, KawalError } from '@kawal/core';

/** How a tool inside a stage gets private copies of the files in scope. */
export interface CopiesInput {
  /** Absolute path of the repository snapshot. */
  readonly snapshotRoot: string;
  /** The files in scope, as repository-relative POSIX paths. */
  readonly files: readonly string[];
  /** The folder the copies go in: created for each run and removed after it. */
  readonly viewRoot: string;
  /** Larger files are skipped. */
  readonly maxFileBytes: number;
  /** Most bytes copied for one run (raised to `maxFileBytes` if lower). */
  readonly batchBytes: number;
  /** File names never copied, such as a tool's ignore files. */
  readonly skipNames?: ReadonlySet<string>;
  /**
   * Where a file's copy goes, relative to `viewRoot`: its own path by default. Lets a tool see an
   * extension it recognizes. Must give each file a different path.
   */
  readonly viewName?: (file: string) => string;
  /**
   * Called for each file over `maxFileBytes`. When set, such a file is not skipped silently: an
   * empty file takes its place in the view, so the tool still lists its path, and `oversize`
   * hears about it (with the file's own path). The placeholder is in the same run as the copies
   * it is listed with.
   */
  readonly oversize?: (file: string) => void;
  /** Runs the tool on the copies in `viewRoot`. `run` counts from 1. */
  readonly scan: (run: number) => Promise<void>;
}

/** Files copied at once: enough to keep the I/O threads busy. */
const CHUNK = 64;

/**
 * Lets a tool scan exactly the files in scope without touching the repository folder: copies
 * them into `viewRoot`, calls `scan`, and removes the copies, in runs of at most `batchBytes`, so
 * any amount of code fits the stage's in-memory `/tmp`. A file over `maxFileBytes` is skipped, or
 * replaced by an empty placeholder when `oversize` is set. Returns how many runs were made (none
 * when nothing is copied).
 * - Only regular files reached through real folders are copied, never anything behind a symbolic
 *   link, so nothing outside the snapshot is read. One directory listing per folder checks this.
 * - Copying beats pointing a tool at the snapshot mount: on Docker Desktop every file access
 *   through the mount is slow, and a tool's own ignore files in the repository can't apply.
 * Throws `SANDBOX_COPY_FAILED` when the files can't be listed or copied.
 */
export async function scanCopies(input: CopiesInput): Promise<number> {
  const budget = Math.max(input.batchBytes, input.maxFileBytes);
  let queue: string[];
  try {
    queue = await plainFiles(input.snapshotRoot, input.files, input.skipNames ?? new Set());
  } catch (error) {
    throw copyFailed(error);
  }
  let runs = 0;
  let used = 0;
  let copied = 0;
  const scan = async () => {
    runs += 1;
    await input.scan(runs);
    await rm(input.viewRoot, { recursive: true, force: true });
    used = 0;
    copied = 0;
  };
  /** Copies one file into the view if it fits the current run; false if it must wait for the next. */
  const copyIn = async (file: string): Promise<boolean> => {
    const source = path.join(input.snapshotRoot, ...file.split('/'));
    const { size } = await stat(source);
    if (size > input.maxFileBytes) {
      if (input.oversize !== undefined) {
        const target = path.join(input.viewRoot, ...(input.viewName?.(file) ?? file).split('/'));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, '', { flag: 'wx' });
        copied += 1;
        input.oversize(file);
      }
      return true;
    }
    if (used + size > budget) {
      return false;
    }
    used += size;
    const target = path.join(input.viewRoot, ...(input.viewName?.(file) ?? file).split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target, constants.COPYFILE_EXCL);
    copied += 1;
    return true;
  };
  while (queue.length > 0) {
    const chunk = queue.splice(0, CHUNK);
    let waiting: string[];
    try {
      const fits = await Promise.all(chunk.map(copyIn));
      waiting = chunk.filter((_, i) => fits[i] !== true);
    } catch (error) {
      throw copyFailed(error);
    }
    if (waiting.length > 0) {
      // The run is full: scan it, then start the next with the files that didn't fit.
      await scan();
      queue.unshift(...waiting);
    }
  }
  if (copied > 0) {
    await scan();
  }
  return runs;
}

/**
 * The files in scope that are regular files reached through real folders only, never through a
 * symbolic link, leaving out `skipNames`. One directory listing per folder in scope.
 */
async function plainFiles(
  snapshotRoot: string,
  files: readonly string[],
  skipNames: ReadonlySet<string>,
): Promise<string[]> {
  const wanted = [...new Set(files)].filter(
    (file) => isRepoPath(file) && !skipNames.has(path.posix.basename(file)),
  );
  // Folders to list, by depth: the root (depth 0), then every folder on the way to a file.
  const levels: Set<string>[] = [new Set([''])];
  for (const file of wanted) {
    const parts = file.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      (levels[depth] ??= new Set()).add(parts.slice(0, depth).join('/'));
    }
  }
  // Entry types as listed, without following links: a symbolic link is neither a file nor a folder.
  // A folder is listed only once its parent's listing shows it is a real folder.
  const kinds = new Map<string, 'file' | 'folder' | 'other'>([['', 'folder']]);
  for (const level of levels) {
    const real = [...level].filter((folder) => kinds.get(folder) === 'folder');
    await Promise.all(
      real.map(async (folder) => {
        const entries = await readdir(path.join(snapshotRoot, ...folder.split('/')), {
          withFileTypes: true,
        });
        for (const entry of entries) {
          const kind = entry.isFile() ? 'file' : entry.isDirectory() ? 'folder' : 'other';
          kinds.set(folder === '' ? entry.name : `${folder}/${entry.name}`, kind);
        }
      }),
    );
  }
  return wanted.filter((file) => {
    const parts = file.split('/');
    return (
      parts.slice(0, -1).every((_, i) => kinds.get(parts.slice(0, i + 1).join('/')) === 'folder') &&
      kinds.get(file) === 'file'
    );
  });
}

function copyFailed(cause: unknown): KawalError {
  return new KawalError('SANDBOX_COPY_FAILED', 'Could not copy the files in scope.', { cause });
}
