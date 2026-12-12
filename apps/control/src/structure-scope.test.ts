// ADR-019 steps 1-2 in the control plane: KAWAL_PR_SCOPE decides what flags a scan gets, every scan
// mode gets the repository's own pack, and the daily prune keeps the packs under one total limit.
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';
import { StructurePack } from '@kawal/pipeline';

import { loadServerConfig } from './config.ts';
import { pruneState, pruneStructureCache } from './housekeeping.ts';
import { structureArgs, structureFor, structurePackFile } from './scan.ts';
import { scanInVm } from './vm.ts';
import type { VmProvider } from './vm.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-structure-scope-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const KEY = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';
const env = (extra: Record<string, string> = {}) => ({
  KAWAL_APP_ID: '1',
  KAWAL_DATA_DIR: dir,
  KAWAL_WEBHOOK_SECRET: 'a-webhook-secret-of-enough-length',
  KAWAL_PRIVATE_KEY: KEY,
  ...extra,
});

describe('J1c: KAWAL_PR_SCOPE', () => {
  it('is change unless set, accepts repository, and rejects anything else', () => {
    expect(loadServerConfig(env()).prScope).toBe('change');
    expect(
      loadServerConfig(env({ KAWAL_PR_SCOPE: 'repository', KAWAL_SANDBOX: 'none' })).prScope,
    ).toBe('repository');
    let error: unknown;
    try {
      loadServerConfig(env({ KAWAL_PR_SCOPE: 'everything' }));
    } catch (caught) {
      error = caught;
    }
    expect(isKawalError(error, 'SERVER_CONFIG_INVALID')).toBe(true);
  });

  it('J2: accepts repository with the Docker sandbox, since the read runs inside the stage', () => {
    expect(
      loadServerConfig(env({ KAWAL_PR_SCOPE: 'repository', KAWAL_SANDBOX: 'docker' })).prScope,
    ).toBe('repository');
  });

  it('passes no flag under change, and the scope and this repository’s own pack under repository', () => {
    expect(structureArgs(structureFor('change', dir, 42, 5))).toEqual([]);
    expect(structureArgs(structureFor('repository', dir, 42, 5))).toEqual([
      '--scope',
      'repository',
      '--structure-cache',
      path.join(dir, 'structure-cache', '42-5.pack'),
    ]);
    expect(structurePackFile(dir, 7, 5)).not.toBe(structurePackFile(dir, 42, 5));
  });
});

async function collect(data: () => AsyncIterable<Uint8Array>): Promise<number> {
  let size = 0;
  for await (const chunk of data()) {
    size += chunk.byteLength;
  }
  return size;
}

function vmProvider(commands: string[], uploads: string[], readBack: () => string): VmProvider {
  return {
    create: () =>
      Promise.resolve({
        exec: (command) => {
          commands.push(command);
          return Promise.resolve({
            exitCode: 0,
            stdout: 'kawal-exit=0\n',
            stderr: '',
            timedOut: false,
          });
        },
        write: async (file, data) => {
          uploads.push(file);
          await collect(data);
        },
        read: (file) => Promise.resolve(file.endsWith('.b64') ? readBack() : '{}'),
        checkpoint: () => Promise.resolve(),
        destroy: () => Promise.resolve(),
      }),
    checkpoints: () => Promise.resolve([]),
    deleteCheckpoint: () => Promise.resolve(),
  };
}

const vmInput = {
  image: 'img',
  checkout: () =>
    (async function* () {
      await Promise.resolve();
      yield new Uint8Array();
    })(),
  baseSha: 'a'.repeat(40),
  ignored: [],
};

async function packBytes(key: string, text: string): Promise<Uint8Array> {
  const pack = StructurePack.empty();
  await pack.put(key.repeat(64), text);
  return (await pack.toBytes())!;
}

describe('J2: the Railway VM scan carries the pack in and out', () => {
  it('uploads the pack with the checkout and keeps a valid one the VM returns', async () => {
    const packFile = structurePackFile(dir, 42, 5);
    await mkdir(path.dirname(packFile), { recursive: true });
    await writeFile(packFile, await packBytes('a', '{"probes":[]}'));
    const returned = Buffer.from(await packBytes('b', '{"probes":[],"value":1}')).toString(
      'base64',
    );
    const commands: string[] = [];
    const uploads: string[] = [];
    // The result is not a valid scan, so the call rejects after running the command.
    await scanInVm(
      vmProvider(commands, uploads, () => returned),
      { ...vmInput, structure: { packFile } },
      () => undefined,
    ).catch(() => undefined);
    expect(uploads).toContain('/work/structure.pack');
    expect(commands[0]).toContain('--scope repository --structure-cache /work/structure.pack');
    const kept = await StructurePack.parse(await readFile(packFile));
    expect(await kept?.get('b'.repeat(64))).toBe('{"probes":[],"value":1}');
  });

  it('does not keep a returned pack that is damaged or too large', async () => {
    const packFile = structurePackFile(dir, 42, 5);
    await mkdir(path.dirname(packFile), { recursive: true });
    const good = await packBytes('a', '{"probes":[]}');
    await writeFile(packFile, good);
    for (const bad of [
      Buffer.from('not a pack').toString('base64'),
      'A'.repeat(100 * 1024 * 1024),
    ]) {
      await scanInVm(
        vmProvider([], [], () => bad),
        { ...vmInput, structure: { packFile } },
        () => undefined,
      ).catch(() => undefined);
      expect(Buffer.from(await readFile(packFile)).equals(Buffer.from(good))).toBe(true);
    }
  });

  it('gives a scan without structure no pack and no scope flag', async () => {
    const commands: string[] = [];
    await scanInVm(
      vmProvider(commands, [], () => ''),
      vmInput,
      () => undefined,
    ).catch(() => undefined);
    expect(commands[0]).not.toContain('--scope');
  });
});

describe('J2: the packs stay under one total limit', () => {
  const MB = 1024 * 1024;
  async function pack(name: string, size: number, usedSecondsAgo: number) {
    const file = path.join(dir, name);
    await writeFile(file, Buffer.alloc(size));
    const when = new Date(Date.now() - usedSecondsAgo * 1000);
    await utimes(file, when, when);
  }
  const names = async () => (await readdir(dir)).toSorted();

  it('deletes the packs used longest ago until they fit', async () => {
    await pack('1-1.pack', MB, 400);
    await pack('2-1.pack', MB, 300);
    await pack('3-1.pack', MB, 200);
    await pack('4-1.pack', MB, 100);
    expect(pruneStructureCache(dir, 2 * MB)).toBe(2);
    expect(await names()).toEqual(['3-1.pack', '4-1.pack']);
  });

  it('deletes nothing when they fit, and nothing when there is no cache yet', async () => {
    await pack('1-1.pack', MB, 10);
    expect(pruneStructureCache(dir, 5 * MB)).toBe(0);
    expect(pruneStructureCache(path.join(dir, 'missing'), 5 * MB)).toBe(0);
  });

  it('drops the folders step 1 left and old temporary files, but not a fresh one', async () => {
    await mkdir(path.join(dir, '42', 'ab'), { recursive: true });
    await pack('1-1.pack.x.tmp', 10, 7200);
    await pack('2.pack.y.tmp', 10, 5);
    expect(pruneStructureCache(dir, 5 * MB)).toBe(2);
    expect(await names()).toEqual(['2.pack.y.tmp']);
  });

  it('is part of the daily prune', async () => {
    const state = {
      pruneDeliveries: () => 0,
      pruneAiCache: () => 0,
      pruneAnalyses: () => 0,
      pruneAiCalls: () => 0,
    };
    await pack('1-1.pack', 3 * MB, 10);
    expect(pruneState(state, dir)).toMatchObject({ structureCache: 0 });
    expect(pruneState(state)).toMatchObject({ structureCache: 0 });
    expect(await names()).toEqual(['1-1.pack']);
  });
});

describe('FR-COST-01: a structure pack serves one pull request only (a pack comes back from a stage that read hostile content)', () => {
  const DAY = 24 * 3600 * 1000;
  async function pack(name: string, ageDays: number) {
    const file = path.join(dir, name);
    await writeFile(file, Buffer.alloc(10));
    const when = new Date(Date.now() - ageDays * DAY);
    await utimes(file, when, when);
  }

  it('gives two pull requests of one repository different packs', () => {
    expect(structurePackFile(dir, 42, 5)).not.toBe(structurePackFile(dir, 42, 6));
    expect(structurePackFile(dir, 42, 5)).toBe(path.join(dir, 'structure-cache', '42-5.pack'));
  });

  it('reuses the same pack for a re-scan of the same pull request', () => {
    expect(structureFor('repository', dir, 42, 5)).toEqual(structureFor('repository', dir, 42, 5));
  });

  it('uses no pack under change scope', () => {
    expect(structureFor('change', dir, 42, 5)).toBeUndefined();
  });

  it('deletes a pack unused for 30 days and keeps a recent one', async () => {
    await pack('1-1.pack', 31);
    await pack('1-2.pack', 29);
    expect(pruneStructureCache(dir)).toBe(1);
    expect((await readdir(dir)).toSorted()).toEqual(['1-2.pack']);
  });

  it('deletes a .pack with an old or odd name, even a fresh one', async () => {
    await pack('42.pack', 0);
    await pack('42-5-6.pack', 0);
    await pack('x-5.pack', 0);
    await pack('42-5.pack', 0);
    expect(pruneStructureCache(dir)).toBe(3);
    expect((await readdir(dir)).toSorted()).toEqual(['42-5.pack']);
  });
});
