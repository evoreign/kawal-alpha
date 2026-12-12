/**
 * Whether a repository-relative POSIX path matches a glob from `paths.include` / `paths.exclude`.
 * The glob must match the whole path. `**` matches any number of whole segments (including none),
 * `*` any characters within a segment, `?` one character within a segment; everything else is
 * literal and case-sensitive. A glob ending in `/` matches everything under that directory.
 * Written here because Node's `path.matchesGlob` is still experimental.
 */
export function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path);
}

const cache = new Map<string, RegExp>();

function globToRegExp(glob: string): RegExp {
  const cached = cache.get(glob);
  if (cached !== undefined) {
    return cached;
  }
  const pattern = glob.endsWith('/') ? `${glob}**` : glob;
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] ?? '';
    if (char === '*' && pattern[i + 1] === '*') {
      const atStart = i === 0 || pattern[i - 1] === '/';
      const atEnd = i + 2 === pattern.length || pattern[i + 2] === '/';
      if (atStart && atEnd) {
        // `**/` → zero or more segments; a trailing `**` → everything below.
        source += i + 2 === pattern.length ? '.*' : '(?:[^/]+/)*';
        i += i + 2 === pattern.length ? 1 : 2;
        continue;
      }
    }
    if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[\\^$.|+()[\]{}]/g, '\\$&');
    }
  }
  const regexp = new RegExp(`^${source}$`);
  cache.set(glob, regexp);
  return regexp;
}

/**
 * Applies `paths.include` (default: everything) then `paths.exclude`, returning the files in scope
 * sorted by code unit.
 */
export function filterPaths(
  files: readonly string[],
  include: readonly string[] | undefined,
  exclude: readonly string[] | undefined,
): string[] {
  return files
    .filter(
      (file) =>
        (include === undefined || include.some((glob) => matchesGlob(file, glob))) &&
        !(exclude ?? []).some((glob) => matchesGlob(file, glob)),
    )
    .toSorted();
}
