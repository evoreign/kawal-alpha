import { randomUUID } from 'node:crypto';
import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { hostname as osHostname } from 'node:os';
import path from 'node:path';

import { KawalError } from '@kawal/core';

const LOCK_FILE = 'kawal-server.lock';

/** How often the holder refreshes its heartbeat. */
export const LEASE_HEARTBEAT_MS = 10_000;
/** A lease whose heartbeat is older than this is dead: its holder stopped or lost the volume. */
// Short, so a server killed hard (no release) is replaced within Railway's 60 s health check:
// the next start waits for a lease that stops beating instead of crash-looping (see main.ts).
export const LEASE_STALE_MS = 30_000;

interface Lease {
  readonly hostname: string;
  readonly bootId: string;
  /** Milliseconds since the epoch of the holder's last heartbeat. */
  readonly heartbeatAt: number;
}

export interface LockOptions {
  readonly hostname?: string;
  readonly bootId?: string;
  readonly now?: () => number;
  /** 0 writes no heartbeat timer (tests). */
  readonly heartbeatMs?: number;
}

function readLease(file: string): Lease | 'unreadable' {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<Lease>;
    if (
      typeof value.hostname === 'string' &&
      typeof value.bootId === 'string' &&
      typeof value.heartbeatAt === 'number'
    ) {
      return { hostname: value.hostname, bootId: value.bootId, heartbeatAt: value.heartbeatAt };
    }
  } catch {
    // not a lease: a lock from an older version (a bare PID), or half written
  }
  return 'unreadable';
}

/**
 * Makes this process the only kawal-server on `dataDir`. One worker handling deliveries in order is
 * what keeps pushes, replies, and ticked boxes from racing each other; a second server on the same
 * folder would scan the same pull requests at the same time and post comments twice.
 *
 * The lock is a lease (G2): hostname, a random boot ID, and a heartbeat refreshed every 30 s. A
 * process ID can't tell two containers apart (it is 1 in each), so liveness is the heartbeat: a
 * lease is stale only when its heartbeat is older than 30 s, or when this same boot wrote it.
 * A stale lease is taken over; a live one makes this process refuse to start. The lock of an older
 * version (no lease in it) counts as live until its file hasn't changed for 30 s. Returns a
 * function that stops the heartbeat and deletes the lock, but only while it is still this
 * process's own.
 */
export function acquireLock(dataDir: string, options: LockOptions = {}): () => void {
  const file = path.join(dataDir, LOCK_FILE);
  const me = { hostname: options.hostname ?? osHostname(), bootId: options.bootId ?? randomUUID() };
  const now = options.now ?? (() => Date.now());
  const write = (): string => JSON.stringify({ ...me, heartbeatAt: now() });
  const isMine = (): boolean => {
    const lease = readLease(file);
    return lease !== 'unreadable' && lease.bootId === me.bootId && lease.hostname === me.hostname;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, write());
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new KawalError('SERVER_LOCK_FAILED', `Cannot create ${file}.`, { cause: error });
      }
      const lease = readLease(file);
      const age =
        lease === 'unreadable'
          ? now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity)
          : now() - lease.heartbeatAt;
      const sameBoot =
        lease !== 'unreadable' && lease.bootId === me.bootId && lease.hostname === me.hostname;
      if (!sameBoot && !(age > LEASE_STALE_MS)) {
        const who =
          lease === 'unreadable' ? 'another server' : `another kawal-server (${lease.hostname})`;
        throw new KawalError(
          'SERVER_ALREADY_RUNNING',
          `${who} is using ${dataDir} (its lease was refreshed ${String(Math.max(0, Math.round(age / 1000)))} s ago). Run one server per data folder.`,
        );
      }
      try {
        unlinkSync(file); // stale: its holder stopped
      } catch {
        // someone else took it over first; the next attempt sees their live lease
      }
    }
    if (attempt === 2) {
      throw new KawalError('SERVER_LOCK_FAILED', `Cannot take over ${file}.`);
    }
  }
  const timer =
    (options.heartbeatMs ?? LEASE_HEARTBEAT_MS) > 0
      ? setInterval(() => {
          try {
            if (isMine()) {
              const temp = `${file}.${me.bootId}.tmp`;
              writeFileSync(temp, write());
              renameSync(temp, file);
            }
          } catch {
            // a missed beat is retried at the next one; two missed beats are still within 30 s
          }
        }, options.heartbeatMs ?? LEASE_HEARTBEAT_MS)
      : undefined;
  timer?.unref();
  return () => {
    if (timer !== undefined) {
      clearInterval(timer);
    }
    try {
      if (isMine()) {
        unlinkSync(file);
      }
    } catch {
      // already gone
    }
  };
}

/**
 * Removes what an earlier run left when it stopped mid-scan: temporary checkouts and their ignore
 * lists. Runs before the worker starts, so nothing in use is touched.
 */
export function removeLeftovers(dataDir: string): number {
  let removed = 0;
  for (const name of readdirSync(dataDir)) {
    if (name.startsWith('checkout-')) {
      rmSync(path.join(dataDir, name), { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}

const DAY_MS = 24 * 3600 * 1000;

/** What all the repositories' structure packs together may take on disk (ADR-019 step 2). */
export const STRUCTURE_CACHE_LIMIT_BYTES = 1024 * 1024 * 1024;

/** A pack unused for this long is deleted: a closed pull request leaves its pack behind. */
const STRUCTURE_PACK_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/** The only pack name the server writes: `<repository id>-<pull number>.pack`. */
const PACK_NAME = /^\d+-\d+\.pack$/;

/** A temporary file of a pack write that is older than this belongs to an interrupted write. */
const STALE_TEMP_MS = 3600_000;

/**
 * Keeps the structure packs (`<repository id>-<pull number>.pack`, one per pull request, in
 * `root`) within `maxBytes` in all: when they are over it, the packs used longest ago go first (a
 * scan that uses a pack touches it). A pack unused for 30 days goes too. A `.pack` with any other
 * name (the old shared `<repository id>.pack`) goes at once, since a pack shared across pull
 * requests is not trusted. Also drops what step 1 left (a folder per repository) and temporary
 * files of interrupted writes. Each pack is already capped by what a scan may return. Returns the
 * number of files and folders removed.
 */
export function pruneStructureCache(
  root: string,
  maxBytes: number = STRUCTURE_CACHE_LIMIT_BYTES,
  now: number = Date.now(),
): number {
  let deleted = 0;
  const packs: { file: string; size: number; used: number }[] = [];
  for (const name of readdirOrEmpty(root)) {
    const file = path.join(root, name);
    const info = statSync(file, { throwIfNoEntry: false });
    if (info === undefined) {
      continue;
    }
    if (info.isDirectory()) {
      rmSync(file, { recursive: true, force: true });
      deleted++;
    } else if (name.endsWith('.pack')) {
      if (!PACK_NAME.test(name) || now - info.mtimeMs > STRUCTURE_PACK_MAX_AGE_MS) {
        rmSync(file, { force: true });
        deleted++;
        continue;
      }
      packs.push({ file, size: info.size, used: info.mtimeMs });
    } else if (name.endsWith('.tmp') && now - info.mtimeMs > STALE_TEMP_MS) {
      rmSync(file, { force: true });
      deleted++;
    }
  }
  let total = packs.reduce((sum, pack) => sum + pack.size, 0);
  for (const pack of packs.toSorted((a, b) => a.used - b.used || (a.file < b.file ? -1 : 1))) {
    if (total <= maxBytes) {
      break;
    }
    rmSync(pack.file, { force: true });
    total -= pack.size;
    deleted++;
  }
  return deleted;
}

function readdirOrEmpty(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Deletes what is past its retention (S-D3): finished deliveries and cached model answers after 30
 * days; finished analyses and model-call records after 90. Unfinished analyses are kept. `pr_heads`
 * has no timestamp, so it is not pruned here. Returns the number of rows deleted per kind.
 */
export function pruneState(
  state: {
    pruneDeliveries(maxAgeMs: number): number;
    pruneAiCache(maxAgeMs: number): number;
    pruneAnalyses(maxAgeMs: number): number;
    pruneAiCalls(maxAgeMs: number): number;
  },
  /** The folder of the per-repository structure caches, when the server keeps them. */
  structureCacheRoot?: string,
): Record<'deliveries' | 'aiCache' | 'analyses' | 'aiCalls' | 'structureCache', number> {
  return {
    structureCache: structureCacheRoot === undefined ? 0 : pruneStructureCache(structureCacheRoot),
    deliveries: state.pruneDeliveries(30 * DAY_MS),
    aiCache: state.pruneAiCache(30 * DAY_MS),
    analyses: state.pruneAnalyses(90 * DAY_MS),
    aiCalls: state.pruneAiCalls(90 * DAY_MS),
  };
}
