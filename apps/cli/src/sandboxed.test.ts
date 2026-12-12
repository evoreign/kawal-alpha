import { chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { currentSnapshotDir, openSnapshot } from './advisories.ts';
import { planSnapshotMount, privateSnapshotCopy, readableByOthers } from './sandboxed.ts';
import { writeFixtureSnapshot } from '../test/osv-snapshot.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-snapshot-mount-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('SEC-02: the advisory snapshot reaches a non-root stage without loosening permissions', () => {
  it.each<[boolean, boolean, 'direct' | 'copy']>([
    [false, false, 'direct'],
    [false, true, 'direct'],
    [true, true, 'direct'],
    [true, false, 'copy'],
  ])('as root %s, readable by others %s: %s', async (asRoot, readable, expected) => {
    expect(
      await planSnapshotMount(dir, { asRoot, readableByOthers: () => Promise.resolve(readable) }),
    ).toBe(expected);
  });

  it('makes a private copy owned by the stage user that still opens as a snapshot', async () => {
    await writeFixtureSnapshot(dir);
    const snapshot = (await currentSnapshotDir(dir)) ?? '';
    await mkdir(path.join(snapshot, 'not-a-file'));
    const owners: string[] = [];
    const copy = await privateSnapshotCopy(
      snapshot,
      { uid: 65534, gid: 65534 },
      (file, uid, gid) => {
        owners.push(`${path.basename(file)} ${String(uid)}:${String(gid)}`);
        return Promise.resolve();
      },
    );
    try {
      expect((await readdir(copy)).toSorted()).toEqual([
        'exploits.jsonl',
        'go.jsonl',
        'manifest.json',
        'npm.jsonl',
        'pypi.jsonl',
      ]);
      expect(owners).toContain(`${path.basename(copy)} 65534:65534`);
      expect(owners).toContain('manifest.json 65534:65534');
      expect((await openSnapshot(copy)).lookup('npm', 'lodash')).toHaveLength(1);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'detects a snapshot other users cannot read (POSIX)',
    async () => {
      await writeFixtureSnapshot(dir);
      const snapshot = (await currentSnapshotDir(dir)) ?? '';
      await chmod(snapshot, 0o755);
      expect(await readableByOthers(snapshot)).toBe(true);
      await chmod(snapshot, 0o700);
      expect(await readableByOthers(snapshot)).toBe(false);
    },
  );
});
