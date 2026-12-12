import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

/** Downloading and building a snapshot takes a few minutes; a stuck one is stopped. */
const UPDATE_TIMEOUT_MS = 60 * 60_000;

/** Whether `dir` holds an advisory snapshot (`kawal advisories update` writes `current.json`). */
export function hasAdvisorySnapshot(dir: string): boolean {
  return existsSync(path.join(dir, 'current.json'));
}

/**
 * How old the current advisory data is, in milliseconds, or undefined if there is none. The
 * manifest holds no build time (its ID is a content hash), so this is the modification time of
 * `current.json`, which every update rewrites, even when it reuses an identical snapshot.
 */
export function advisorySnapshotAgeMs(dir: string, now: number): number | undefined {
  try {
    return Math.max(0, now - statSync(path.join(dir, 'current.json')).mtimeMs);
  } catch {
    return undefined;
  }
}

/**
 * Refreshes advisory data by age rather than by uptime (S-D2): `check()` runs an update when there
 * is no snapshot or it is at least `hours` old, and never two at once. Call it at startup and
 * then hourly, so frequent redeploys cannot keep the data from refreshing.
 */
export function createAdvisoryRefresher(input: {
  readonly dir: string;
  readonly hours: number;
  readonly now: () => number;
  readonly update: () => Promise<void>;
}): () => Promise<boolean> {
  let updating = false;
  return async () => {
    if (updating) {
      return false;
    }
    const age = advisorySnapshotAgeMs(input.dir, input.now());
    if (age !== undefined && age < input.hours * 3600_000) {
      return false;
    }
    updating = true;
    try {
      await input.update();
    } finally {
      updating = false;
    }
    return true;
  };
}

/**
 * Runs `kawal advisories update` into `dir` as a child process with the allowlisted environment,
 * and resolves with its last line of output. The update installs a new snapshot atomically, so
 * scans running meanwhile keep reading the previous one.
 */
export function updateAdvisorySnapshot(input: {
  readonly cliPath: string;
  readonly dir: string;
  readonly env: Record<string, string>;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [input.cliPath, 'advisories', 'update', '--advisories-dir', input.dir],
      { stdio: ['ignore', 'ignore', 'pipe'], env: input.env, windowsHide: true },
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4000);
    });
    const timer = setTimeout(() => {
      child.kill();
    }, UPDATE_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const last = stderr.trim().split('\n').at(-1) ?? '';
      if (code === 0) {
        resolve(last);
      } else {
        reject(new Error(`kawal advisories update exited with ${String(code)}: ${last}`));
      }
    });
  });
}
