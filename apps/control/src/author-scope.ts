import { KawalError } from '@kawal/core';

/** Whose pull requests Kawal reviews (FR-APP-15): every author (`*`), or these logins, in lower case. */
export type AuthorScope = '*' | ReadonlySet<string>;

/**
 * Reads `KAWAL_AUTHORS`: unset or `*` for every author, else logins separated by commas, ignoring
 * case (`alice, Bob`; a bot's login keeps its `[bot]`). A pull request by anyone else is left
 * alone, so Kawal can start with one person's work.
 */
export function loadAuthorScope(env: NodeJS.ProcessEnv): AuthorScope {
  const value = (env.KAWAL_AUTHORS ?? '').trim();
  if (value === '' || value === '*') {
    return '*';
  }
  const logins = value
    .split(',')
    .map((login) => login.trim().toLowerCase())
    .filter((login) => login !== '');
  if (logins.length === 0 || !logins.every((login) => /^[a-z0-9_.[\]-]+$/u.test(login))) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_AUTHORS lists logins separated by commas, or *.',
    );
  }
  return new Set(logins);
}

/** Whether Kawal reviews pull requests by `author` (FR-APP-15). */
export function inAuthorScope(scope: AuthorScope, author: string): boolean {
  return scope === '*' || scope.has(author.toLowerCase());
}
