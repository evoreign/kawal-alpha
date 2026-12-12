import { err, isRepoPath, KawalError, ok } from '@kawal/core';
import type { Result } from '@kawal/core';

/**
 * The parts of a canonical symbol ID (ARCHITECTURE §4.1):
 *
 * ```
 * <ecosystem>:<package>@<version>/<module-path>#<qualified-name>   dependency code
 * app:<repo-relative-path>#<qualified-name>                       first-party code
 * ```
 */
export type SymbolIdParts =
  | {
      readonly kind: 'dependency';
      /** Lowercase ecosystem name, e.g. `npm`, `maven`, `pypi`, `go`. */
      readonly ecosystem: string;
      /** e.g. `lodash`, `@nestjs/core`, `com.fasterxml.jackson.core:jackson-databind`. */
      readonly packageName: string;
      readonly version: string;
      /** Path inside the package, POSIX-style, e.g. `lib/client.js`. */
      readonly modulePath: string;
      readonly qualifiedName: string;
    }
  | {
      readonly kind: 'app';
      /** Repository-relative POSIX path, e.g. `src/routes/user.ts`. */
      readonly path: string;
      readonly qualifiedName: string;
    };

const ECOSYSTEM = /^[a-z0-9][a-z0-9.-]*$/;
// A leading `@` is an npm scope; any other `@` would make the version boundary ambiguous.
const PACKAGE_NAME = /^@?[^\s@#]+$/;
const VERSION = /^[^\s/@#]+$/;
const CONTROL_CHARACTER = /\p{Cc}/u;

/** Formats a canonical symbol ID. Throws `SYMBOL_ID_INVALID` if a part can't be represented. */
export function formatSymbolId(parts: SymbolIdParts): string {
  const problem = findProblem(parts);
  if (problem !== undefined) {
    throw new KawalError('SYMBOL_ID_INVALID', problem);
  }
  return parts.kind === 'app'
    ? `app:${parts.path}#${parts.qualifiedName}`
    : `${parts.ecosystem}:${parts.packageName}@${parts.version}/${parts.modulePath}#${parts.qualifiedName}`;
}

/**
 * Parses a canonical symbol ID, e.g. from adapter output. Accepts exactly the strings
 * `formatSymbolId` produces, so `formatSymbolId(parseSymbolId(id).value) === id`.
 */
export function parseSymbolId(id: string): Result<SymbolIdParts, string> {
  // Qualified names may contain `#` (JavaScript private members), so split at the first one.
  const hash = id.indexOf('#');
  const colon = id.indexOf(':');
  if (hash === -1 || colon === -1 || colon > hash) {
    return err(`"${id}" is not <ecosystem>:<...>#<qualified-name>.`);
  }
  const ecosystem = id.slice(0, colon);
  const location = id.slice(colon + 1, hash);
  const qualifiedName = id.slice(hash + 1);
  let parts: SymbolIdParts;
  if (ecosystem === 'app') {
    parts = { kind: 'app', path: location, qualifiedName };
  } else {
    const match = /^(@?[^@]+)@([^/@]+)\/(.*)$/.exec(location);
    if (match === null) {
      return err(`"${id}" has no <package>@<version>/<module-path>.`);
    }
    const [, packageName = '', version = '', modulePath = ''] = match;
    parts = { kind: 'dependency', ecosystem, packageName, version, modulePath, qualifiedName };
  }
  const problem = findProblem(parts);
  return problem === undefined ? ok(parts) : err(problem);
}

function findProblem(parts: SymbolIdParts): string | undefined {
  const { qualifiedName } = parts;
  if (qualifiedName.length === 0 || CONTROL_CHARACTER.test(qualifiedName)) {
    return 'qualifiedName must be non-empty without control characters.';
  }
  if (parts.kind === 'app') {
    return isPathWithoutHash(parts.path)
      ? undefined
      : `path "${parts.path}" must be a repository-relative POSIX path without "#".`;
  }
  if (!ECOSYSTEM.test(parts.ecosystem) || parts.ecosystem === 'app') {
    return `ecosystem "${parts.ecosystem}" must be lowercase letters, digits, "." or "-", and not "app".`;
  }
  if (!PACKAGE_NAME.test(parts.packageName)) {
    return `packageName "${parts.packageName}" must be non-empty without whitespace, "#", or a non-leading "@".`;
  }
  if (!VERSION.test(parts.version)) {
    return `version "${parts.version}" must be non-empty without whitespace, "/", "@", or "#".`;
  }
  if (!isPathWithoutHash(parts.modulePath)) {
    return `modulePath "${parts.modulePath}" must be a relative POSIX path without "#".`;
  }
  return undefined;
}

function isPathWithoutHash(path: string): boolean {
  return isRepoPath(path) && !path.includes('#') && !CONTROL_CHARACTER.test(path);
}
