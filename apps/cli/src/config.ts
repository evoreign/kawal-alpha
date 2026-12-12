// The only module that reads the environment (apps/AGENTS.md).
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Where advisory snapshots are kept: `KAWAL_ADVISORIES_DIR` if set, else the user's cache folder
 * (`%LOCALAPPDATA%\kawal\advisories` on Windows, `$XDG_CACHE_HOME/kawal/advisories` or
 * `~/.cache/kawal/advisories` elsewhere).
 */
export function defaultAdvisoriesDir(): string {
  const explicit = process.env.KAWAL_ADVISORIES_DIR;
  if (explicit !== undefined && explicit !== '') {
    return explicit;
  }
  const cache =
    process.platform === 'win32'
      ? (process.env.LOCALAPPDATA ?? path.join(homedir(), 'AppData', 'Local'))
      : (process.env.XDG_CACHE_HOME ?? path.join(homedir(), '.cache'));
  return path.join(cache, 'kawal', 'advisories');
}

/**
 * The environment for the Docker CLI in sandbox mode (PATH, DOCKER_HOST, …). It configures the
 * Docker client only; the sandboxed stage itself receives none of it.
 */
export function dockerCliEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}
