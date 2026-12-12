import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { gitleaksVersion, runGitleaks } from './gitleaks.ts';
import type { GitleaksTool } from './gitleaks.ts';
import { scanSecrets } from './scan.ts';

/**
 * Stands in for gitleaks: the first argument picks a behavior. A scan reports a hit for every
 * `SECRET=<value>` line of the files in the scanned folder, and records its arguments,
 * environment, and the files it saw next to its report (`<report>.fake.json`).
 */
const FAKE_GITLEAKS = `
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [mode, ...args] = process.argv.slice(2);
if (args[0] === 'version') {
  process.stdout.write(mode === 'odd-version' ? 'gitleaks, a fine version\\n' : 'v8.30.1\\n');
  process.exit(0);
}
if (mode === 'fail') {
  process.stderr.write('kawal-test-tool-output\\n');
  process.exit(3);
}
if (mode === 'hang') {
  setTimeout(() => {}, 60000);
} else {
  const view = args[1];
  const report = args[args.indexOf('--report-path') + 1];
  if (mode === 'bad-json') {
    writeFileSync(report, 'kawal-test-tool-output {');
  } else if (mode !== 'no-report') {
    const walk = (dir) =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
      );
    const files = walk(view);
    const hits = [];
    for (const file of files) {
      readFileSync(file, 'utf8').split('\\n').forEach((line, i) => {
        const match = /SECRET=(\\S+)/.exec(line);
        if (match) {
          hits.push({ RuleID: 'generic-api-key', File: file, SymlinkFile: '', StartLine: i + 1,
            EndLine: i + 1, Match: line, Secret: match[1] });
        }
      });
    }
    writeFileSync(report, JSON.stringify(hits));
    const seen = files.map((file) => path.relative(view, file).split(path.sep).join('/')).sort();
    writeFileSync(report + '.fake.json', JSON.stringify({ args, env: Object.keys(process.env), seen }));
  }
}
`;

/** Low-entropy and clearly fake, so secret scanners on this repository don't flag the test. */
const SECRET = 'kawal-test-example-value-1234';

let base: string;
let script: string;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'kawal-secrets-test-'));
  script = path.join(base, 'fake-gitleaks.mjs');
  await writeFile(script, FAKE_GITLEAKS);
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const fake = (mode: string): GitleaksTool => ({
  binary: process.execPath,
  prefixArgs: [script, mode],
  config: '/opt/kawal/gitleaks.toml',
  emptyIgnoreFile: '/opt/kawal/empty.gitleaksignore',
});

let snapshot: string;
let work: string;
beforeEach(async () => {
  snapshot = await mkdtemp(path.join(base, 'snapshot-'));
  work = await mkdtemp(path.join(base, 'work-'));
});

async function put(entries: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(entries)) {
    await mkdir(path.dirname(path.join(snapshot, name)), { recursive: true });
    await writeFile(path.join(snapshot, name), content);
  }
}

interface FakeRun {
  args: string[];
  env: string[];
  seen: string[];
}

/** What the fake gitleaks recorded, one entry per run. */
async function fakeRuns(): Promise<FakeRun[]> {
  const names = (await readdir(work)).filter((name) => name.endsWith('.fake.json')).toSorted();
  return Promise.all(
    names.map(async (name) => JSON.parse(await readFile(path.join(work, name), 'utf8')) as FakeRun),
  );
}

const failsWith = (code: string, text: RegExp) =>
  expect.toSatisfy(
    (error: unknown) => isKawalError(error, code) && text.test(error.message),
  ) as Error;

describe('FR-SEC-01: gitleaks sees exactly the files in scope', () => {
  it("copies the files in scope, never a .gitleaksignore, and passes Kawal's settings", async () => {
    await put({
      'src/config.ts': `export const x = 1;\nSECRET=${SECRET}\n`,
      '.gitleaksignore': 'src/config.ts:generic-api-key:2\n',
      'sub/.gitleaksignore': 'x\n',
      'notes.txt': `SECRET=${SECRET}\n`,
    });
    const run = await runGitleaks({
      tool: fake('scan'),
      snapshotRoot: snapshot,
      files: ['src/config.ts', '.gitleaksignore', 'sub/.gitleaksignore', 'missing.ts'],
      workDir: work,
    });
    const [recorded, ...more] = await fakeRuns();
    expect(more).toEqual([]);
    expect(recorded?.seen).toEqual(['src/config.ts']);
    const args = recorded?.args ?? [];
    expect(args.slice(0, 2)).toEqual(['dir', run.viewRoot]);
    for (const pair of [
      ['--config', '/opt/kawal/gitleaks.toml'],
      ['--gitleaks-ignore-path', '/opt/kawal/empty.gitleaksignore'],
      ['--exit-code', '0'],
      ['--report-format', 'json'],
    ]) {
      const at = args.indexOf(pair[0] ?? '');
      expect(args.slice(at, at + 2)).toEqual(pair);
    }
    expect(args).toContain('--ignore-gitleaks-allow');
    expect(args).not.toContain('--follow-symlinks');
    // On Windows, libuv always adds the variables a process needs to start (SYSTEMROOT, PATH, ...).
    // Nothing else may appear; on Linux, where gitleaks really runs, the environment is empty.
    const windowsRequired = new Set(
      'HOMEDRIVE HOMEPATH LOGONSERVER PATH SYSTEMDRIVE SYSTEMROOT TEMP USERDOMAIN USERNAME USERPROFILE WINDIR'.split(
        ' ',
      ),
    );
    expect(recorded?.env.filter((name) => !windowsRequired.has(name.toUpperCase()))).toEqual([]);
    expect(run.reports).toEqual([
      [expect.objectContaining({ File: path.join(run.viewRoot, 'src', 'config.ts') })],
    ]);
  });

  it('splits the scan into several runs when the files exceed one, and keeps every hit', async () => {
    const files = ['a.txt', 'b.txt', 'c.txt', 'd/e.txt'];
    await put(Object.fromEntries(files.map((file) => [file, `SECRET=${SECRET}-${file}\n`])));
    const run = await runGitleaks({
      tool: fake('scan'),
      snapshotRoot: snapshot,
      files,
      workDir: work,
      maxFileBytes: 64,
      batchBytes: 80,
    });
    const runs = await fakeRuns();
    expect(runs.length).toBeGreaterThan(1);
    expect(runs.flatMap((r) => r.seen).toSorted()).toEqual(files);
    expect(run.reports.flat()).toHaveLength(4);
  });

  it('FR-SEC-02: returns redacted findings and deletes the copies and reports', async () => {
    await put({ 'src/config.ts': `SECRET=${SECRET}\n` });
    const temp = await mkdtemp(path.join(base, 'temp-'));
    const scan = await scanSecrets({
      tool: fake('scan'),
      snapshotRoot: snapshot,
      files: ['src/config.ts'],
      tempDir: temp,
    });
    expect(scan.version).toBe('8.30.1');
    expect(scan.findings.map((f) => [f.location.file, f.location.startLine])).toEqual([
      ['src/config.ts', 1],
    ]);
    expect(JSON.stringify(scan.findings)).not.toContain(SECRET);
    expect(await readdir(temp)).toEqual([]);
  });
});

// Copying (size limits, symbolic links, runs) is tested with scanCopies in @kawal/sandbox.

describe('FR-SEC-01: a gitleaks failure is reported, without its output', () => {
  const runAs = async (mode: string, timeoutMs?: number) => {
    await put({ 'src/app.ts': 'export {};\n' });
    return runGitleaks({
      tool: fake(mode),
      snapshotRoot: snapshot,
      files: ['src/app.ts'],
      workDir: work,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  };

  it('fails when gitleaks exits with an error', async () => {
    await expect(runAs('fail')).rejects.toThrow(
      failsWith('SECRETS_SCAN_FAILED', /^gitleaks exited with code 3\.$/),
    );
  });

  it('fails when gitleaks runs past its time limit', async () => {
    await expect(runAs('hang', 300)).rejects.toThrow(
      failsWith('SECRETS_SCAN_FAILED', /ran past 0\.3 s/),
    );
  });

  it('fails when gitleaks writes no report', async () => {
    await expect(runAs('no-report')).rejects.toThrow(
      failsWith('SECRETS_SCAN_FAILED', /wrote no report/),
    );
  });

  it('fails when the report is not JSON, without quoting it', async () => {
    await expect(runAs('bad-json')).rejects.toThrow(
      failsWith('SECRETS_SCAN_FAILED', /^The gitleaks report is not JSON\.$/),
    );
  });

  it('fails when gitleaks cannot be started', async () => {
    await put({ 'src/app.ts': 'export {};\n' });
    const missing = { ...fake('scan'), binary: path.join(base, 'no-such-gitleaks') };
    await expect(
      runGitleaks({ tool: missing, snapshotRoot: snapshot, files: ['src/app.ts'], workDir: work }),
    ).rejects.toThrow(failsWith('SECRETS_SCAN_FAILED', /Could not start gitleaks/));
  });

  it('runs no gitleaks when no file is in scope', async () => {
    const run = await runGitleaks({
      tool: fake('fail'),
      snapshotRoot: snapshot,
      files: [],
      workDir: work,
    });
    expect(run.reports).toEqual([]);
  });

  it('deletes its temporary folder when the scan fails', async () => {
    await put({ 'src/app.ts': 'export {};\n' });
    const temp = await mkdtemp(path.join(base, 'temp-'));
    await expect(
      scanSecrets({
        tool: fake('bad-json'),
        snapshotRoot: snapshot,
        files: ['src/app.ts'],
        tempDir: temp,
      }),
    ).rejects.toThrow(failsWith('SECRETS_SCAN_FAILED', /not JSON/));
    expect(await readdir(temp)).toEqual([]);
  });

  it('reads the version gitleaks reports, and refuses anything else', async () => {
    expect(await gitleaksVersion(fake('scan'))).toBe('8.30.1');
    await expect(gitleaksVersion(fake('odd-version'))).rejects.toThrow(
      failsWith('SECRETS_SCAN_FAILED', /something other than a version/),
    );
  });
});
