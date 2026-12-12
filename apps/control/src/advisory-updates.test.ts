import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createAdvisoryRefresher } from './advisory-updates.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-refresh-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 10, 13, 12);
const hours = (n: number) => n * 3600_000;

async function snapshotAged(ageMs: number): Promise<void> {
  const file = path.join(dir, 'current.json');
  await writeFile(file, '{}');
  const when = new Date(NOW - ageMs);
  await utimes(file, when, when);
}

describe('S-D2: advisory data refreshes by age, not by uptime', () => {
  const run = async (ageMs: number | undefined) => {
    if (ageMs !== undefined) {
      await snapshotAged(ageMs);
    }
    let calls = 0;
    const check = createAdvisoryRefresher({
      dir,
      hours: 24,
      now: () => NOW,
      update: () => {
        calls += 1;
        return Promise.resolve();
      },
    });
    await check();
    return calls;
  };

  it('refreshes at startup when the snapshot is older than the setting', async () => {
    expect(await run(hours(25))).toBe(1);
  });

  it('refreshes at exactly the setting, and when there is no snapshot', async () => {
    expect(await run(hours(24))).toBe(1);
  });

  it('does not refresh when the snapshot is fresh', async () => {
    expect(await run(hours(2))).toBe(0);
  });

  it('runs one update at a time', async () => {
    let calls = 0;
    let finish: () => void = () => undefined;
    const check = createAdvisoryRefresher({
      dir,
      hours: 24,
      now: () => NOW,
      update: () => {
        calls += 1;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    });
    const first = check();
    expect(await check()).toBe(false);
    finish();
    expect(await first).toBe(true);
    expect(calls).toBe(1);
  });
});
