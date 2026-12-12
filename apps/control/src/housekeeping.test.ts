import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';
import { ServiceState } from '@kawal/state';

import { acquireLock, pruneState, removeLeftovers } from './housekeeping.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-housekeeping-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const LOCK = (): string => path.join(dir, 'kawal-server.lock');
const lease = (bootId: string, heartbeatAt: number, hostname = 'box-b'): string =>
  JSON.stringify({ hostname, bootId, heartbeatAt });

describe('G2: one kawal-server per data folder, by lease', () => {
  const mine = { hostname: 'box-a', bootId: 'boot-a', heartbeatMs: 0 };

  it('refuses a live lease from another boot id, even with the same process ID', async () => {
    await writeFile(LOCK(), lease('boot-b', 1_000_000));
    let error: unknown;
    try {
      acquireLock(dir, { ...mine, now: () => 1_000_000 + 20_000 });
    } catch (caught) {
      error = caught;
    }
    expect(isKawalError(error, 'SERVER_ALREADY_RUNNING')).toBe(true);
    expect(await readFile(LOCK(), 'utf8')).toContain('boot-b');
  });

  it('takes over a lease whose heartbeat is older than the stale limit (30 s)', async () => {
    await writeFile(LOCK(), lease('boot-b', 1_000_000));
    const release = acquireLock(dir, { ...mine, now: () => 1_000_000 + 31_000 });
    expect(await readFile(LOCK(), 'utf8')).toContain('boot-a');
    release();
    expect(existsSync(LOCK())).toBe(false);
  });

  it('takes over a lease written by the same host and boot id', async () => {
    await writeFile(LOCK(), lease('boot-a', 1_000_000, 'box-a'));
    acquireLock(dir, { ...mine, now: () => 1_000_001 })();
  });

  it('release deletes the lease only while it is still its own', async () => {
    const release = acquireLock(dir, { ...mine, now: () => 5 });
    await writeFile(LOCK(), lease('boot-b', 5));
    release();
    expect(await readFile(LOCK(), 'utf8')).toContain('boot-b');
  });

  it('treats a lock from an older version as live until its file is 30 s old', async () => {
    await writeFile(LOCK(), '1');
    expect(() => acquireLock(dir, mine)).toThrow(/Run one server per data folder/);
    acquireLock(dir, { ...mine, now: () => Date.now() + 31_000 })();
  });

  it('refreshes its heartbeat', async () => {
    let now = 1_000;
    const release = acquireLock(dir, { ...mine, heartbeatMs: 10, now: () => now });
    now = 9_000;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(JSON.parse(await readFile(LOCK(), 'utf8'))).toMatchObject({ heartbeatAt: 9_000 });
    release();
  });
});

describe('leftovers from a run that stopped mid-scan', () => {
  it('removes checkouts and their ignore lists, and nothing else', async () => {
    await mkdir(path.join(dir, 'checkout-abc', 'src'), { recursive: true });
    await writeFile(path.join(dir, 'checkout-abc.ignored.json'), '[]');
    await writeFile(path.join(dir, 'kawal.db'), '');
    expect(removeLeftovers(dir)).toBe(2);
    expect(existsSync(path.join(dir, 'kawal.db'))).toBe(true);
    expect(existsSync(path.join(dir, 'checkout-abc'))).toBe(false);
  });
});

describe('S-D3: the daily prune', () => {
  it('removes old rows and keeps unfinished analyses', () => {
    let now = 1_000;
    const state = new ServiceState(path.join(dir, 'kawal.db'), () => now);
    const day = 24 * 3600 * 1000;
    state.claimAnalysis('1:1:done', 'd1');
    state.completeAnalysis('1:1:done');
    state.claimAnalysis('1:1:open', 'd2');
    state.recordAiCall(1, { repositoryId: 1, pullNumber: 1 }, 'sha', '{}');
    now += 100 * day;
    expect(pruneState(state)).toMatchObject({ analyses: 1, aiCalls: 1 });
    expect(state.analysisExists('1:1:done')).toBe(false);
    expect(state.analysisExists('1:1:open')).toBe(true);
    state.close();
  });
});
