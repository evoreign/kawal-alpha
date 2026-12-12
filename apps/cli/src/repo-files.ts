import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';

import { isRepoPath } from '@kawal/core';

/** The folder of installed dependencies: never listed in a full scan (too many files). */
const DEPENDENCY_FOLDER = 'node_modules';

/** Directories never listed: version-control internals and installed dependencies. */
const SKIPPED_DIRECTORIES = new Set(['.git', DEPENDENCY_FOLDER]);

export interface RepoListing {
  /** Repository-relative POSIX paths, sorted. */
  readonly files: readonly string[];
  /** Entries left out because they can't be represented safely (symlinks, odd names). */
  readonly skipped: readonly string[];
}

/**
 * Lists the regular files under `root`. Symbolic links are never followed, so a link can't pull
 * files from outside the checkout into the scan. Names that aren't valid repository paths (for
 * example a backslash in a Linux file name) are skipped and reported, not guessed at.
 */
export async function listRepoFiles(root: string): Promise<RepoListing> {
  const files: string[] = [];
  const skipped: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    const directory = await opendir(path.join(root, relative));
    for await (const entry of directory) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        skipped.push(child);
      } else if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) {
          await walk(child);
        }
      } else if (entry.isFile()) {
        (isRepoPath(child) ? files : skipped).push(child);
      }
    }
  };
  await walk('');
  return { files: files.toSorted(), skipped: skipped.toSorted() };
}

/** Whether a repository path has a segment that names the folder of installed dependencies. */
export function isVendoredPath(file: string): boolean {
  return file.split('/').includes(DEPENDENCY_FOLDER);
}

/**
 * The changed files inside a folder of installed dependencies that exist under `root` as regular
 * files (only the secrets check reads them). A symbolic link, or a file behind one, is never
 * included, and neither is a name that isn't a repository path. Sorted.
 */
export async function listVendoredFiles(
  root: string,
  changed: readonly string[],
): Promise<string[]> {
  const found: string[] = [];
  for (const file of changed.filter((f) => isVendoredPath(f) && isRepoPath(f))) {
    const parts = file.split('/');
    let regular = true;
    for (let i = 1; i <= parts.length && regular; i += 1) {
      const info = await lstat(path.join(root, ...parts.slice(0, i))).catch(() => undefined);
      regular = i === parts.length ? info?.isFile() === true : info?.isDirectory() === true;
    }
    if (regular) {
      found.push(file);
    }
  }
  return found.toSorted();
}
