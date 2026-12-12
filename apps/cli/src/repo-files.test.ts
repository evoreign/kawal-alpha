import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isVendoredPath, listRepoFiles, listVendoredFiles } from './repo-files.ts';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kawal-repo-files-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(name: string): Promise<void> {
  await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, name), 'x\n');
}

/** Symbolic links need a privilege on some Windows setups: undefined when none can be made. */
async function link(target: string, name: string): Promise<boolean> {
  try {
    await symlink(target, path.join(root, name));
    return true;
  } catch {
    return false;
  }
}

describe('FR-SEC-01: changed files in a folder of installed dependencies are found for the secrets check', () => {
  it('names a path with a node_modules segment, at any depth', () => {
    expect(isVendoredPath('node_modules/x/index.js')).toBe(true);
    expect(isVendoredPath('web/node_modules/x/index.js')).toBe(true);
    expect(isVendoredPath('src/my_node_modules.js')).toBe(false);
  });

  it('lists a changed regular file, and not an unchanged one or one that is gone', async () => {
    await put('node_modules/changed/index.js');
    await put('node_modules/unchanged/index.js');
    await put('src/app.js');
    expect(
      await listVendoredFiles(root, [
        'node_modules/changed/index.js',
        'node_modules/deleted/index.js',
        'src/app.js',
      ]),
    ).toEqual(['node_modules/changed/index.js']);
  });

  it('never lists a symbolic link, or a file behind one', async () => {
    await put('real/index.js');
    await mkdir(path.join(root, 'node_modules'), { recursive: true });
    const linked = await link(path.join(root, 'real/index.js'), 'node_modules/file-link.js');
    const dirLinked = await link(path.join(root, 'real'), 'node_modules/dir-link');
    if (!linked || !dirLinked) {
      return;
    }
    expect(
      await listVendoredFiles(root, [
        'node_modules/file-link.js',
        'node_modules/dir-link/index.js',
      ]),
    ).toEqual([]);
  });

  it('a full scan still lists no node_modules file', async () => {
    await put('node_modules/x/index.js');
    await put('web/node_modules/y.js');
    await put('src/app.js');
    expect((await listRepoFiles(root)).files).toEqual(['src/app.js']);
  });
});
