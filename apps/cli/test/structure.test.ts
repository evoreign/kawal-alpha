// ADR-019 step 1: `kawal scan --base --scope repository` reads the whole repository's structure
// (through the structure cache) and reports how much it parsed, without changing a finding.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScanResult } from '@kawal/core';

import { EXIT, runCli } from '../src/cli.ts';
import { DEFAULT_ANALYZE_IMAGE } from '../src/sandboxed.ts';
import { writeFixtureSnapshot } from './osv-snapshot.ts';

vi.setConfig({ testTimeout: 60_000 });

let advisoriesDir: string;
beforeAll(async () => {
  advisoriesDir = await mkdtemp(path.join(tmpdir(), 'kawal-structure-advisories-'));
  await writeFixtureSnapshot(advisoriesDir);
});
afterAll(async () => {
  await rm(advisoriesDir, { recursive: true, force: true });
});

let root: string;
let cacheFile: string;
let cacheDir: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kawal-structure-'));
  cacheDir = await mkdtemp(path.join(tmpdir(), 'kawal-structure-cache-'));
  cacheFile = path.join(cacheDir, 'repo.pack');
  git('init', '-q', '-b', 'main');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(cacheDir, { recursive: true, force: true });
});

function git(...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Kawal Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'core.autocrlf=false',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: root, encoding: 'utf8' },
  ).trim();
}

async function commit(entries: Record<string, string>, message: string): Promise<void> {
  for (const [name, content] of Object.entries(entries)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

async function scan(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(['scan', '--no-sandbox', ...args, '--advisories-dir', advisoriesDir], {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    cwd: root,
  });
  return { code, stderr, result: stdout === '' ? undefined : (JSON.parse(stdout) as ScanResult) };
}

const manifest = (dependencies: Record<string, string>) =>
  `${JSON.stringify({ name: 'demo', dependencies }, null, 2)}\n`;

const ROUTES = [
  "import { Router } from 'express';",
  "import { load } from './store';",
  'export const router = Router();',
  "router.get('/a', requireAuth, (req, res) => res.send(load(req.query.id)));",
  "router.get('/b', requireAuth, (req, res) => res.send(load(req.query.id)));",
  '',
].join('\n');

/** main: two guarded routes in an untouched file; the change adds a vulnerable dependency and an open route. */
async function repository(): Promise<void> {
  await commit(
    {
      'package.json': manifest({ express: '4.19.2' }),
      'src/store.ts': 'export function load(id: string) { return id; }\n',
      'src/routes.ts': ROUTES,
      'src/other.ts': 'export const other = 1;\n',
    },
    'base',
  );
  git('checkout', '-q', '-b', 'feature');
  await commit(
    {
      'package.json': manifest({ express: '4.19.2', lodash: '4.17.15' }),
      'src/routes.ts': `${ROUTES}router.get('/c', (req, res) => res.send('open'));\n`,
    },
    'feature',
  );
}

describe('J1b: --scope repository changes no finding', () => {
  it('reports the same findings with and without it, and adds only facts.structure', async () => {
    await repository();
    const plain = await scan('--base', 'main');
    const whole = await scan('--base', 'main', '--scope', 'repository');
    expect(plain.code).toBe(whole.code);
    expect(plain.result?.findings.length).toBeGreaterThan(0);
    expect(whole.result?.findings).toEqual(plain.result?.findings);
    expect(whole.result?.files).toEqual(plain.result?.files);
    const { structure, ...wholeFacts } = whole.result?.facts ?? {};
    expect(wholeFacts).toEqual(plain.result?.facts);
    expect(plain.result?.facts?.structure).toBeUndefined();
    expect(structure).toMatchObject({
      scope: 'repository',
      files: 4,
      parsedFiles: 4,
      cachedFiles: 0,
    });
    expect(Number.isInteger(structure?.millis)).toBe(true);
  });

  it('J1a: with a pack file the second scan serves unchanged files from it', async () => {
    await repository();
    const cold = await scan(
      '--base',
      'main',
      '--scope',
      'repository',
      '--structure-cache',
      cacheFile,
    );
    expect(cold.result?.facts?.structure).toMatchObject({
      files: 4,
      parsedFiles: 4,
      cachedFiles: 0,
    });
    expect(await readdir(cacheDir)).toEqual(['repo.pack']);
    const warm = await scan(
      '--base',
      'main',
      '--scope',
      'repository',
      '--structure-cache',
      cacheFile,
    );
    expect(warm.result?.facts?.structure).toMatchObject({
      files: 4,
      parsedFiles: 0,
      cachedFiles: 4,
    });
    expect(warm.result?.findings).toEqual(cold.result?.findings);
    // A change to one file: that file is parsed again, the rest come from the cache.
    await commit({ 'src/other.ts': 'export const other = 2;\n' }, 'tweak');
    const edited = await scan(
      '--base',
      'main',
      '--scope',
      'repository',
      '--structure-cache',
      cacheFile,
    );
    expect(edited.result?.facts?.structure).toMatchObject({
      files: 4,
      parsedFiles: 1,
      cachedFiles: 3,
    });
  });
});

describe('J1b: the options are checked', () => {
  it.each([
    [['--scope', 'repository']],
    [['--scope', 'everything', '--base', 'main']],
    [['--structure-cache', 'cache', '--base', 'main']],
  ])('rejects %j', async (args) => {
    await repository();
    const result = await scan(...args);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toMatch(/^kawal: --/);
  });
});

const warmArgs = () => ['--base', 'main', '--scope', 'repository', '--structure-cache', cacheFile];

describe('J2: the map is one pack file, found by git blob ID', () => {
  it('serves a file from the pack, but parses one edited in the working tree and not committed', async () => {
    await repository();
    await scan(...warmArgs());
    const clean = await scan(...warmArgs());
    expect(clean.result?.facts?.structure).toMatchObject({ parsedFiles: 0, cachedFiles: 4 });
    // Not committed: git's blob ID still names the old content, so the file must be read instead.
    await writeFile(path.join(root, 'src/other.ts'), 'export const other = 3;\n');
    const dirty = await scan(...warmArgs());
    expect(dirty.result?.facts?.structure).toMatchObject({ parsedFiles: 1, cachedFiles: 3 });
  });

  it('treats a damaged pack as an empty cache and replaces it', async () => {
    await repository();
    await writeFile(cacheFile, 'this is not a pack');
    const first = await scan(...warmArgs());
    expect(first.code).not.toBe(EXIT.usage);
    expect(first.result?.facts?.structure).toMatchObject({ parsedFiles: 4, cachedFiles: 0 });
    const second = await scan(...warmArgs());
    expect(second.result?.facts?.structure).toMatchObject({ parsedFiles: 0, cachedFiles: 4 });
  });

  it('does not write the pack again when nothing changed', async () => {
    await repository();
    await scan(...warmArgs());
    const before = (await stat(cacheFile)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await scan(...warmArgs());
    expect((await stat(cacheFile)).mtimeMs).toBe(before);
  });
});

// The same scan in the Docker sandbox: the read happens inside the stage, the pack goes in
// read-only and the updated one comes back through /scratch.
const dockerReady =
  spawnSync('docker', ['image', 'inspect', DEFAULT_ANALYZE_IMAGE], { stdio: 'ignore' }).status ===
  0;
// The test runs four sandboxed scans, and gets the 120 seconds per scan the other Docker tests
// allow: about 35 seconds each alone, and far more while the other Docker tests run beside it.
describe.skipIf(!dockerReady)(
  'J2: --scope repository inside the Docker sandbox',
  { timeout: 4 * 120_000 },
  () => {
    it('builds the map in the stage, keeps the returned pack, and finds the same findings', async () => {
      await repository();
      const run = async (...args: string[]) => {
        let stdout = '';
        const code = await runCli(['scan', ...args, '--advisories-dir', advisoriesDir], {
          stdout: { write: (text: string) => (stdout += text) },
          stderr: { write: () => undefined },
          cwd: root,
        });
        return { code, result: JSON.parse(stdout) as ScanResult };
      };
      const plain = await run('--base', 'main');
      const cold = await run(...warmArgs());
      expect(cold.result.facts?.structure).toMatchObject({ parsedFiles: 4, cachedFiles: 0 });
      expect(cold.result.findings).toEqual(plain.result.findings);
      const warm = await run(...warmArgs());
      expect(warm.result.facts?.structure).toMatchObject({ parsedFiles: 0, cachedFiles: 4 });
      await rm(cacheFile);
      const none = await run(...warmArgs());
      expect(none.result.facts?.structure).toMatchObject({ parsedFiles: 4, cachedFiles: 0 });
    });
  },
);
