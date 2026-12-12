import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { scanCopies } from './copies.ts';

let base: string;
let snapshot: string;
let view: string;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'kawal-copies-test-'));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  snapshot = await mkdtemp(path.join(base, 'snapshot-'));
  view = path.join(await mkdtemp(path.join(base, 'work-')), 'view');
});

async function put(entries: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(entries)) {
    await mkdir(path.dirname(path.join(snapshot, name)), { recursive: true });
    await writeFile(path.join(snapshot, name), content);
  }
}

/** Every file in a folder, as sorted POSIX paths relative to it. */
async function listed(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
    )
    .toSorted();
}

/** Runs `scanCopies` and returns what each run saw in the view. */
async function copiesOf(
  files: readonly string[],
  options: { maxFileBytes?: number; batchBytes?: number; skipNames?: ReadonlySet<string> } = {},
): Promise<string[][]> {
  const runs: string[][] = [];
  const count = await scanCopies({
    snapshotRoot: snapshot,
    files,
    viewRoot: view,
    maxFileBytes: options.maxFileBytes ?? 1024,
    batchBytes: options.batchBytes ?? 1024 * 1024,
    ...(options.skipNames === undefined ? {} : { skipNames: options.skipNames }),
    scan: async (run) => {
      expect(run).toBe(runs.length + 1);
      runs.push(await listed(view));
    },
  });
  expect(count).toBe(runs.length);
  return runs;
}

describe('SEC-02: tools in a stage scan private copies of exactly the files in scope', () => {
  it('copies the files in scope, leaving out skipped names and files that do not exist', async () => {
    await put({ 'src/a.ts': 'a\n', 'src/.ignore-me': 'x\n', 'notes.txt': 'n\n' });
    const runs = await copiesOf(['src/a.ts', 'src/.ignore-me', 'missing.ts', 'src/a.ts'], {
      skipNames: new Set(['.ignore-me']),
    });
    expect(runs).toEqual([['src/a.ts']]);
    // The copies are gone after the run.
    await expect(readdir(view)).rejects.toThrow();
  });

  it('splits the files into several runs when they exceed one, copying each file once', async () => {
    const files = ['a.txt', 'b.txt', 'c.txt', 'd/e.txt'];
    await put(Object.fromEntries(files.map((file) => [file, 'x'.repeat(30)])));
    const runs = await copiesOf(files, { maxFileBytes: 64, batchBytes: 80 });
    expect(runs.length).toBeGreaterThan(1);
    expect(runs.flat().toSorted()).toEqual(files);
  });

  it('skips files over the size limit', async () => {
    await put({ 'small.txt': 'ok\n', 'big.txt': 'x'.repeat(200) });
    expect(await copiesOf(['big.txt', 'small.txt'], { maxFileBytes: 100 })).toEqual([
      ['small.txt'],
    ]);
  });

  it('puts an empty placeholder for a file over the limit when oversize is set', async () => {
    await put({ 'small.txt': 'ok\n', 'big.txt': 'x'.repeat(200) });
    const heard: string[] = [];
    const runs: Record<string, number>[] = [];
    await scanCopies({
      snapshotRoot: snapshot,
      files: ['big.txt', 'small.txt'],
      viewRoot: view,
      maxFileBytes: 100,
      batchBytes: 1024,
      oversize: (file) => heard.push(file),
      scan: async () => {
        const sizes: Record<string, number> = {};
        for (const name of await listed(view)) {
          sizes[name] = (await stat(path.join(view, name))).size;
        }
        runs.push(sizes);
      },
    });
    expect(heard).toEqual(['big.txt']);
    expect(runs).toEqual([{ 'big.txt': 0, 'small.txt': 3 }]);
  });

  it('runs once for a lone oversize file when oversize is set', async () => {
    await put({ 'big.txt': 'x'.repeat(200) });
    const heard: string[] = [];
    let runs = 0;
    await scanCopies({
      snapshotRoot: snapshot,
      files: ['big.txt'],
      viewRoot: view,
      maxFileBytes: 100,
      batchBytes: 1024,
      oversize: (file) => heard.push(file),
      scan: () => {
        runs += 1;
        return Promise.resolve();
      },
    });
    expect([runs, heard]).toEqual([1, ['big.txt']]);
  });

  it('puts a copy where viewName says', async () => {
    await put({ 'src/a.mts': 'a\n', 'src/b.ts': 'b\n' });
    const runs: string[][] = [];
    await scanCopies({
      snapshotRoot: snapshot,
      files: ['src/a.mts', 'src/b.ts'],
      viewRoot: view,
      maxFileBytes: 1024,
      batchBytes: 1024,
      viewName: (file) => (file.endsWith('.mts') ? `${file}.ts` : file),
      scan: async () => {
        runs.push(await listed(view));
      },
    });
    expect(runs).toEqual([['src/a.mts.ts', 'src/b.ts']]);
  });

  it('makes no run when nothing is copied', async () => {
    expect(await copiesOf([])).toEqual([]);
  });

  it('reports a folder that cannot be listed (SANDBOX_COPY_FAILED)', async () => {
    await expect(
      scanCopies({
        snapshotRoot: path.join(base, 'no-such-snapshot'),
        files: ['a.ts'],
        viewRoot: view,
        maxFileBytes: 1024,
        batchBytes: 1024,
        scan: () => Promise.resolve(),
      }),
    ).rejects.toThrow(
      expect.toSatisfy((error: unknown) => isKawalError(error, 'SANDBOX_COPY_FAILED')) as Error,
    );
  });
});

// File links need privileges on Windows without Developer Mode.
const canLink = await (async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'kawal-link-check-'));
  try {
    await writeFile(path.join(dir, 'target'), '');
    await symlink(path.join(dir, 'target'), path.join(dir, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
})();
if (!canLink) {
  process.stderr.write('Skipping the symbolic link test: this system does not allow file links.\n');
}

describe.skipIf(!canLink)('SEC-02: nothing outside the snapshot is copied', () => {
  it('skips paths that lead through a symbolic link', async () => {
    const outside = await mkdtemp(path.join(base, 'outside-'));
    await writeFile(path.join(outside, 'secret.txt'), 'outside\n');
    await put({ 'src/app.ts': 'export {};\n' });
    await symlink(path.join(outside, 'secret.txt'), path.join(snapshot, 'link.txt'), 'file');
    await symlink(outside, path.join(snapshot, 'linked-dir'), 'dir');
    expect(await copiesOf(['src/app.ts', 'link.txt', 'linked-dir/secret.txt'])).toEqual([
      ['src/app.ts'],
    ]);
  });
});
