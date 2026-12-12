// `kawal scan --disposable-vm` (ADR-013): on a machine that is itself a throwaway sandbox, such as a
// Railway Sandbox VM, every analyzer runs in-process with the tools where the analyze image keeps
// them. Tested by running the CLI inside the analyze image as an ordinary container, which has the
// same tool layout as Kawal's prepared VM. Needs Docker and the image; skips otherwise.
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ScanResult } from '@kawal/core';

import { EXIT, runCli } from '../src/cli.ts';
import { DEFAULT_ANALYZE_IMAGE } from '../src/sandboxed.ts';

const available =
  spawnSync('docker', ['image', 'inspect', DEFAULT_ANALYZE_IMAGE], { stdio: 'ignore' }).status ===
  0;

// A secret in the shape of gitleaks' generic-api-key rule, joined at run time (see sandboxed-scan).
const PLANTED = ['kawal', 'test', 'Qx7mPfNsHdBjYcGeKzTvLrWa'].join('-');

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kawal-vm-'));
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src', 'config.ts'), `export const API_TOKEN = '${PLANTED}';\n`);
  await writeFile(
    path.join(root, 'src', 'db.ts'),
    "export const find = (db, a) => db.query(`SELECT * FROM t WHERE a = '${a}'`);\n",
  );
  for (const dir of [root, path.join(root, 'src')]) {
    await chmod(dir, 0o755);
  }
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!available)('ADR-013: kawal scan --disposable-vm', () => {
  it('runs the secrets and code checks in-process, with the tools where the image keeps them', () => {
    const run = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'none',
        '-v',
        `${root}:/repo:ro`,
        DEFAULT_ANALYZE_IMAGE,
        'scan',
        '/repo',
        '--disposable-vm',
        '--advisories-dir',
        '/tmp/none',
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    // A planted secret blocks a full scan since D1 (a leaked secret is a base of 8.0).
    expect(run.status, run.stderr).toBe(EXIT.gateFailed);
    const result = JSON.parse(run.stdout) as ScanResult;
    expect(result.analyzers?.map((a) => [a.id, a.status])).toEqual([
      ['authz', 'ran'],
      ['dependencies', 'skipped'],
      ['injection', 'ran'],
      ['reachability', 'ran'],
      ['secrets', 'ran'],
      ['taint', 'ran'],
    ]);
    expect(
      result.findings
        .map((f) => [f.kind, f.location.file])
        .toSorted((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    ).toEqual([
      ['secret', 'src/config.ts'],
      ['taint', 'src/db.ts'],
    ]);
    expect(run.stdout + run.stderr).not.toContain(PLANTED.slice(11));
  }, 120_000);

  it("can't be combined with a Docker sandbox image", async () => {
    let stderr = '';
    const code = await runCli(['scan', '--disposable-vm', '--sandbox-image', 'x'], {
      stdout: { write: () => true },
      stderr: { write: (text: string) => (stderr += text) },
      cwd: root,
    });
    expect([code, stderr]).toEqual([EXIT.usage, expect.stringContaining('--disposable-vm')]);
  });
});
