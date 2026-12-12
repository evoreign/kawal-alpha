import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isAffected } from '@kawal/advisories';
import { isKawalError, KawalError } from '@kawal/core';

import { currentSnapshotDir, EPSS_URL, KEV_URL, openSnapshot } from './advisories.ts';
import type { Download } from './advisories.ts';
import { EXIT, runCli } from './cli.ts';
import { FIXTURE_EPSS, storedZip } from '../test/osv-snapshot.ts';

const record = (id: string, ecosystem: string, name: string, fixed: string) =>
  JSON.stringify({
    id,
    summary: `${name} issue`,
    affected: [
      {
        package: { ecosystem, name },
        ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed }] }],
      },
    ],
  });

const ARCHIVES: Record<string, Buffer> = {
  npm: storedZip({ 'GHSA-1.json': record('GHSA-1', 'npm', 'lodash', '4.17.21') }),
  PyPI: storedZip({ 'PYSEC-1.json': record('PYSEC-1', 'PyPI', 'pyyaml', '5.3.1') }),
  Go: storedZip({ 'GO-1.json': record('GO-1', 'Go', 'golang.org/x/text', '0.3.7') }),
};
const KEV = Buffer.from(
  JSON.stringify({
    dateReleased: '2026-10-16T17:02:15.000Z',
    vulnerabilities: [{ cveID: 'CVE-2021-44228' }],
  }),
);
const requested: string[] = [];
const fakeDownload: Download = (url) => {
  requested.push(url);
  if (url === KEV_URL || url === EPSS_URL) {
    return Promise.resolve({ bytes: url === KEV_URL ? KEV : FIXTURE_EPSS, lastModified: '' });
  }
  const ecosystem = /\/([^/]+)\/all\.zip$/.exec(url)?.[1] ?? '';
  const bytes = ARCHIVES[decodeURIComponent(ecosystem)];
  return bytes === undefined
    ? Promise.reject(new KawalError('ADVISORY_DOWNLOAD_FAILED', `no ${url}`))
    : Promise.resolve({ bytes, lastModified: '2026-10-17T03:03:08.000Z' });
};

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-advisories-'));
  requested.length = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function update(download: Download = fakeDownload) {
  let stderr = '';
  const code = await runCli(['advisories', 'update', '--advisories-dir', dir], {
    stdout: { write: () => true },
    stderr: { write: (text: string) => (stderr += text) },
    cwd: dir,
    download,
  });
  return { code, stderr };
}

describe('FR-SCA-03: kawal advisories update', () => {
  it('downloads OSV archives and makes a matching snapshot current', async () => {
    const { code, stderr } = await update();
    expect(code).toBe(EXIT.ok);
    expect(requested).toEqual([
      'https://osv-vulnerabilities.storage.googleapis.com/Go/all.zip',
      'https://osv-vulnerabilities.storage.googleapis.com/npm/all.zip',
      'https://osv-vulnerabilities.storage.googleapis.com/PyPI/all.zip',
      KEV_URL,
      EPSS_URL,
    ]);
    expect(stderr).toContain('is now current');
    expect(stderr).toContain(
      'exploits: 1 CVEs in KEV (2026-10-16T17:02:15.000Z), 1 with EPSS scores (2026-10-17T00:00:00.000Z)',
    );
    const snapshot = await currentSnapshotDir(dir);
    expect(snapshot).toBeDefined();
    const index = await openSnapshot(snapshot ?? '');
    const affected = (eco: string, name: string, version: string) =>
      index.lookup(eco, name).some((a) => isAffected(a, version, undefined));
    expect(affected('npm', 'lodash', '4.17.15')).toBe(true);
    expect(affected('npm', 'lodash', '4.17.21')).toBe(false);
    expect(affected('go', 'golang.org/x/text', '0.3.5')).toBe(true);
    // FR-PRIO-04: KEV and EPSS are read from the same snapshot.
    expect(index.exploits('CVE-2021-44228')).toEqual({ kev: true });
    expect(index.exploits('CVE-2021-23337')).toEqual({ kev: false, epss: 0.00512 });
  });

  it.each([
    ['KEV', KEV_URL],
    ['EPSS', EPSS_URL],
  ])('FR-PRIO-04: keeps the current snapshot when the %s download fails', async (_label, url) => {
    await update();
    const before = await readFile(path.join(dir, 'current.json'), 'utf8');
    const failing: Download = (requestedUrl, progress) =>
      requestedUrl === url
        ? Promise.reject(new KawalError('ADVISORY_DOWNLOAD_FAILED', 'offline'))
        : fakeDownload(requestedUrl, progress);
    const { code, stderr } = await update(failing);
    expect([code, stderr]).toEqual([EXIT.internalError, expect.stringContaining('offline')]);
    expect(await readFile(path.join(dir, 'current.json'), 'utf8')).toBe(before);
  });

  it('gives the same snapshot ID for the same data', async () => {
    await update();
    const first = await readFile(path.join(dir, 'current.json'), 'utf8');
    await update();
    expect(await readFile(path.join(dir, 'current.json'), 'utf8')).toBe(first);
  });

  it('keeps the current snapshot when a download fails', async () => {
    await update();
    const before = await readFile(path.join(dir, 'current.json'), 'utf8');
    const failing: Download = () =>
      Promise.reject(new KawalError('ADVISORY_DOWNLOAD_FAILED', 'offline'));
    const { code, stderr } = await update(failing);
    expect(code).toBe(EXIT.internalError);
    expect(stderr).toContain('ADVISORY_DOWNLOAD_FAILED');
    expect(await readFile(path.join(dir, 'current.json'), 'utf8')).toBe(before);
  });

  it('reports no snapshot before the first update', async () => {
    expect(await currentSnapshotDir(dir)).toBeUndefined();
  });
});

const snapshotInvalid = expect.toSatisfy((error: unknown) =>
  isKawalError(error, 'SNAPSHOT_INVALID'),
) as Error;

describe('FR-SCA-03: current.json is read strictly', () => {
  it('reports invalid JSON instead of treating it as "no snapshot"', async () => {
    await writeFile(path.join(dir, 'current.json'), '{oops');
    await expect(currentSnapshotDir(dir)).rejects.toThrow(snapshotInvalid);
  });

  it('reports a malformed ID', async () => {
    await writeFile(path.join(dir, 'current.json'), JSON.stringify({ id: '../escape' }));
    await expect(currentSnapshotDir(dir)).rejects.toThrow(snapshotInvalid);
  });

  it('reports an unreadable current.json (here: a folder)', async () => {
    await mkdir(path.join(dir, 'current.json'));
    await expect(currentSnapshotDir(dir)).rejects.toThrow(snapshotInvalid);
  });
});

describe('FR-SCA-03: updates never disturb a snapshot in use', () => {
  it('reuses an intact snapshot with the same ID instead of rewriting it', async () => {
    await update();
    const snapshot = (await currentSnapshotDir(dir)) ?? '';
    const before = (await stat(path.join(snapshot, 'manifest.json'))).mtimeMs;
    const { code, stderr } = await update();
    expect(code).toBe(EXIT.ok);
    expect(stderr).toContain('already on disk; reusing it');
    expect((await stat(path.join(snapshot, 'manifest.json'))).mtimeMs).toBe(before);
  });

  it('replaces a snapshot folder with the same ID that was tampered with', async () => {
    await update();
    const snapshot = (await currentSnapshotDir(dir)) ?? '';
    await writeFile(path.join(snapshot, 'npm.jsonl'), 'tampered\n');
    await expect(openSnapshot(snapshot)).rejects.toThrow(snapshotInvalid);
    const { code, stderr } = await update();
    expect(code).toBe(EXIT.ok);
    expect(stderr).not.toContain('reusing');
    expect((await openSnapshot(snapshot)).lookup('npm', 'lodash')).toHaveLength(1);
  });

  it('leaves no staging folders or temporary files behind', async () => {
    await update();
    await update();
    expect(
      (await readdir(dir)).filter(
        (name) => name !== 'current.json' && !/^[0-9a-f]{64}$/.test(name),
      ),
    ).toEqual([]);
  });

  it('removes its temporary file when switching current.json fails', async () => {
    // A folder named current.json makes the final rename fail.
    await mkdir(path.join(dir, 'current.json'));
    const { code } = await update();
    expect(code).toBe(EXIT.internalError);
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('S-D1: old advisory snapshots are pruned', () => {
  const hex = (c: string) => c.repeat(64);

  it('keeps exactly the current and previous snapshots out of three or more', async () => {
    const archives = (name: string) => ({
      ...ARCHIVES,
      npm: storedZip({ 'GHSA-1.json': record('GHSA-1', 'npm', name, '4.17.21') }),
    });
    const ids: string[] = [];
    for (const name of ['aa', 'bb', 'cc', 'dd']) {
      if (name === 'dd') {
        // An old folder and leftovers from a stopped update, planted before the last update.
        await mkdir(path.join(dir, hex('1')));
        await mkdir(path.join(dir, `${hex('2')}.staging-1-x`));
        await mkdir(path.join(dir, `${hex('3')}.discarded-1-x`));
        await writeFile(path.join(dir, 'current.json.1-x.tmp'), '');
        // Two hours old: left by an update that stopped. A fresh one may be another update's
        // work in progress, so it stays.
        const old = new Date(Date.now() - 2 * 3600 * 1000);
        for (const name of [
          `${hex('2')}.staging-1-x`,
          `${hex('3')}.discarded-1-x`,
          'current.json.1-x.tmp',
        ]) {
          await utimes(path.join(dir, name), old, old);
        }
        await mkdir(path.join(dir, `${hex('4')}.staging-2-y`));
      }
      const bytes = archives(name).npm;
      await update((url, progress) =>
        url.includes('/npm/')
          ? Promise.resolve({ bytes, lastModified: '' })
          : fakeDownload(url, progress),
      );
      ids.push(path.basename((await currentSnapshotDir(dir)) ?? ''));
    }
    expect(new Set(ids).size).toBe(4);
    // Exactly the new current (dd) and the previous (cc) remain; the old leftovers are gone, and
    // the fresh staging folder (possibly another update's) is left alone.
    const left = await readdir(dir);
    expect(left).toHaveLength(4);
    expect(left).toEqual(
      expect.arrayContaining(['current.json', ids[2], ids[3], `${hex('4')}.staging-2-y`]),
    );
  });

  it('never deletes a non-snapshot file', async () => {
    await update();
    const keep = ['notes.txt', 'ABC', hex('A'), hex('f').slice(1), `${hex('e')}.keep`, 'sub'];
    await writeFile(path.join(dir, 'notes.txt'), 'x');
    await mkdir(path.join(dir, 'ABC'));
    await mkdir(path.join(dir, hex('A'))); // upper case: not a snapshot ID
    await mkdir(path.join(dir, hex('f').slice(1)));
    await mkdir(path.join(dir, `${hex('e')}.keep`));
    await mkdir(path.join(dir, 'sub'));
    await writeFile(path.join(dir, hex('9')), 'a file named like an ID');
    await update((url, progress) =>
      url.includes('/npm/')
        ? Promise.resolve({
            bytes: storedZip({ 'GHSA-9.json': record('GHSA-9', 'npm', 'zz', '1.0.0') }),
            lastModified: '',
          })
        : fakeDownload(url, progress),
    );
    expect(await readdir(dir)).toEqual(expect.arrayContaining([...keep, hex('9')]));
  });
});
