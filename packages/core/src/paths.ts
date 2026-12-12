/**
 * Whether `path` is a repository-relative POSIX path with exactly one spelling: `src/a.ts`, never
 * `./src/a.ts`, `src//a.ts`, `src/../a.ts`, `/src/a.ts`, `C:/src/a.ts`, or `src\a.ts`. Matches the
 * `RepoPath` definition in `schemas/adapter-protocol.schema.json`.
 */
export function isRepoPath(path: string): boolean {
  return (
    !path.includes('\\') &&
    !/^[A-Za-z]:/.test(path) &&
    path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}
