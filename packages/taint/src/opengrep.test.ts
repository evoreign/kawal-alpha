import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { opengrepVersion, rulesetVersion, runOpengrep } from './opengrep.ts';
import type { OpengrepTool } from './opengrep.ts';
import { scanTaint } from './scan.ts';

/**
 * Stands in for Opengrep: the first argument picks a behavior. A scan reports a match for every
 * `SINK(` line of the files in the scanned folder, and records its arguments, environment, working
 * folder, and the files it saw next to its report (`<report>.fake.json`).
 */
const FAKE_OPENGREP = `
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [mode, ...args] = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write(mode === 'odd-version' ? 'opengrep, a fine version\\n' : '1.30.2\\n');
  process.exit(0);
}
if (mode === 'fail') {
  process.stderr.write('kawal-test-tool-output\\n');
  process.exit(2);
}
const report = args[args.indexOf('--output') + 1];
const view = args[args.length - 1];
if (mode === 'bad-json') {
  writeFileSync(report, 'kawal-test-tool-output {');
} else if (mode !== 'no-report') {
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
    );
  const files = walk(view);
  const results = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    // Like Opengrep 1.30.2: a file with a NUL byte is skipped without a word.
    if (text.includes('\\0')) {
      continue;
    }
    text.split('\\n').forEach((line, i) => {
      if (line.includes('SINK(')) {
        results.push({ check_id: 'js-ts.test.sink', path: file, start: { line: i + 1 },
          end: { line: i + 1 }, extra: { message: 'm', lines: line,
          metadata: { title: 'Test sink', cwe: ['CWE-89'] } } });
      }
    });
  }
  // Like Opengrep: paths.scanned lists the files its rules target (here: .js, .ts, .py).
  const scanned = files.filter((file) => /\\.(?:js|ts|py)$/.test(file)).sort();
  writeFileSync(report, JSON.stringify({ version: '1.30.2', results, errors: [],
    paths: { scanned } }));
  const ignore = path.join(process.cwd(), '.semgrepignore');
  writeFileSync(report + '.fake.json', JSON.stringify({
    args, env: Object.keys(process.env), home: process.env.HOME, cwd: process.cwd(),
    ignore: existsSync(ignore) ? readFileSync(ignore, 'utf8') : null,
    seen: files.map((file) => path.relative(view, file).split(path.sep).join('/')).sort(),
  }));
}
`;

let base: string;
let script: string;
let rules: string;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'kawal-taint-test-'));
  script = path.join(base, 'fake-opengrep.mjs');
  await writeFile(script, FAKE_OPENGREP);
  rules = path.join(base, 'rules');
  await mkdir(path.join(rules, 'js-ts', 'semgrep'), { recursive: true });
  await mkdir(path.join(rules, 'python', 'semgrep'), { recursive: true });
  await mkdir(path.join(rules, 'common'), { recursive: true });
  await writeFile(path.join(rules, 'js-ts', 'semgrep', 'sink.yaml'), 'rules: []\n');
  await writeFile(path.join(rules, 'js-ts', 'semgrep', 'sink.ts'), '// test file\n');
  await writeFile(path.join(rules, 'python', 'semgrep', 'sink.yaml'), 'rules: []\n');
  await writeFile(path.join(rules, 'common', 'capabilities.yaml'), '[]\n');
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const fake = (mode: string, rulesDir = rules): OpengrepTool => ({
  binary: process.execPath,
  prefixArgs: [script, mode],
  rules: rulesDir,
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
  home: string;
  cwd: string;
  ignore: string | null;
  seen: string[];
}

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

// On Windows, libuv always adds the variables a process needs to start (SYSTEMROOT, PATH, ...).
const WINDOWS_REQUIRED = new Set(
  'HOMEDRIVE HOMEPATH LOGONSERVER PATH SYSTEMDRIVE SYSTEMROOT TEMP USERDOMAIN USERNAME USERPROFILE WINDIR'.split(
    ' ',
  ),
);

describe('FR-TAINT-01: Opengrep runs only Kawal rules, on exactly the files in scope', () => {
  it("scans copies with Kawal's settings, where the repository's ignore files can't apply", async () => {
    await put({
      'src/app.ts': 'SINK(input);\n',
      '.semgrepignore': 'src/\n',
      'sub/.semgrepignore': 'x\n',
      '.gitignore': 'src/app.ts\n',
    });
    const run = await runOpengrep({
      tool: fake('scan'),
      snapshotRoot: snapshot,
      files: ['src/app.ts', '.semgrepignore', 'sub/.semgrepignore', '.gitignore'],
      workDir: work,
    });
    const [recorded, ...more] = await fakeRuns();
    expect(more).toEqual([]);
    expect(recorded?.seen).toEqual(['.gitignore', 'src/app.ts']);
    const args = recorded?.args ?? [];
    expect(args[0]).toBe('scan');
    expect(args.at(-1)).toBe(run.viewRoot);
    // Every <language>/semgrep folder, sorted; nothing else from the rules.
    expect(args.filter((_, i) => args[i - 1] === '--config')).toEqual([
      path.join(rules, 'js-ts', 'semgrep'),
      path.join(rules, 'python', 'semgrep'),
    ]);
    for (const flag of [
      '--json',
      '--disable-nosem',
      '--no-git-ignore',
      '--no-rewrite-rule-ids',
      '--taint-intrafile',
      '--disable-version-check',
    ]) {
      expect(args).toContain(flag);
    }
    // One worker: the stage's CPU limit, whatever the host has.
    expect(args.slice(args.indexOf('--jobs'), args.indexOf('--jobs') + 2)).toEqual(['--jobs', '1']);
    // Only HOME, a private folder; started in the work folder, beside an empty .semgrepignore.
    expect(recorded?.env.filter((name) => !WINDOWS_REQUIRED.has(name.toUpperCase()))).toEqual([
      'HOME',
    ]);
    expect(path.relative(work, recorded?.home ?? '')).toBe('home');
    expect(path.relative(work, recorded?.cwd ?? '')).toBe('');
    expect(recorded?.ignore).toBe('');
    expect(run.reports).toEqual([
      expect.objectContaining({
        results: [expect.objectContaining({ path: path.join(run.viewRoot, 'src', 'app.ts') })],
      }),
    ]);
  });

  it('scans a file with a NUL byte, which Opengrep would skip, at the same lines', async () => {
    await put({ 'src/nul.ts': '// harmless \u0000\nSINK(input);\n', 'src/plain.ts': 'SINK(b);\n' });
    const original = await readFile(path.join(snapshot, 'src', 'nul.ts'));
    const run = await runOpengrep({
      tool: fake('scan'),
      snapshotRoot: snapshot,
      files: ['src/nul.ts', 'src/plain.ts'],
      workDir: work,
    });
    const report = run.reports[0] as { results: { path: string; start: { line: number } }[] };
    expect(
      new Set(
        report.results.map((r) => `${path.relative(run.viewRoot, r.path)}:${String(r.start.line)}`),
      ),
    ).toEqual(new Set([`${path.join('src', 'nul.ts')}:2`, `${path.join('src', 'plain.ts')}:1`]));
    // Only the copy changes.
    expect(await readFile(path.join(snapshot, 'src', 'nul.ts'))).toEqual(original);
  });

  it('scans .mts and .cts copies as .ts, unless that name is another file in scope', async () => {
    await put({
      'src/a.mts': 'SINK(a);\n',
      'src/b.cts': 'SINK(b);\n',
      'src/c.mts': 'SINK(c);\n',
      'src/c.mts.ts': 'SINK(c2);\n',
    });
    const run = await runOpengrep({
      tool: fake('scan'),
      snapshotRoot: snapshot,
      files: ['src/a.mts', 'src/b.cts', 'src/c.mts', 'src/c.mts.ts'],
      workDir: work,
    });
    const [recorded] = await fakeRuns();
    expect(recorded?.seen).toEqual(['src/a.mts.ts', 'src/b.cts.ts', 'src/c.mts', 'src/c.mts.ts']);
    expect(new Map(run.renamed)).toEqual(
      new Map([
        ['src/a.mts.ts', 'src/a.mts'],
        ['src/b.cts.ts', 'src/b.cts'],
      ]),
    );
  });

  it('lists the files over the size limit that its rules target as unread (FR-TAINT-01)', async () => {
    await put({
      'src/big.js': 'SINK(a);\n'.repeat(50),
      'src/big.mts': 'SINK(a);\n'.repeat(50),
      'src/small.js': 'SINK(b);\n',
      'lock/package-lock.json': 'x'.repeat(500),
      'img/pic.png': 'x'.repeat(500),
    });
    const files = [
      'src/big.js',
      'src/big.mts',
      'src/small.js',
      'lock/package-lock.json',
      'img/pic.png',
    ];
    const run = () =>
      runOpengrep({
        tool: fake('scan'),
        snapshotRoot: snapshot,
        files,
        workDir: work,
        maxFileBytes: 100,
      });
    const first = await run();
    expect(first.unread).toEqual(['src/big.js', 'src/big.mts']);
    // The placeholder is empty: no finding comes from a file that was not read.
    const report = first.reports[0] as { results: { path: string }[] };
    expect(report.results.map((r) => path.relative(first.viewRoot, r.path))).toEqual([
      path.join('src', 'small.js'),
    ]);
    // Determinism: a second run over a fresh folder gives the same list.
    const again = await mkdtemp(path.join(base, 'work-'));
    const second = await runOpengrep({
      tool: fake('scan'),
      snapshotRoot: snapshot,
      files: files.toReversed(),
      workDir: again,
      maxFileBytes: 100,
    });
    expect(second.unread).toEqual(first.unread);
  });

  it('has nothing unread when every file fits', async () => {
    await put({ 'a.js': 'SINK(a);\n' });
    const run = await runOpengrep({
      tool: fake('scan'),
      snapshotRoot: snapshot,
      files: ['a.js'],
      workDir: work,
    });
    expect(run.unread).toEqual([]);
  });

  it('fails when there are no rules', async () => {
    const empty = await mkdtemp(path.join(base, 'no-rules-'));
    await put({ 'src/app.ts': 'SINK(input);\n' });
    await expect(
      runOpengrep({
        tool: fake('scan', empty),
        snapshotRoot: snapshot,
        files: ['src/app.ts'],
        workDir: work,
      }),
    ).rejects.toThrow(failsWith('TAINT_SCAN_FAILED', /^No rules found/));
  });

  it('versions the rule set by the rule files only (FR-UX-11)', async () => {
    const before = await rulesetVersion(rules);
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    // Test files beside the rules don't change it.
    await writeFile(path.join(rules, 'js-ts', 'semgrep', 'sink.ts'), '// changed test\n');
    expect(await rulesetVersion(rules)).toBe(before);
    await writeFile(path.join(rules, 'python', 'semgrep', 'sink.yaml'), 'rules: [] # changed\n');
    expect(await rulesetVersion(rules)).not.toBe(before);
    await writeFile(path.join(rules, 'python', 'semgrep', 'sink.yaml'), 'rules: []\n');
    expect(await rulesetVersion(rules)).toBe(before);
    // The same rule with Windows line endings is the same rule set.
    await writeFile(path.join(rules, 'python', 'semgrep', 'sink.yaml'), 'rules: []\r\n');
    expect(await rulesetVersion(rules)).toBe(before);
    await writeFile(path.join(rules, 'python', 'semgrep', 'sink.yaml'), 'rules: []\n');
  });

  it('returns findings and the versions, and deletes its folder', async () => {
    await put({ 'src/app.ts': 'const a = 1;\nSINK(input);\n' });
    const temp = await mkdtemp(path.join(base, 'temp-'));
    const scan = await scanTaint({
      tool: fake('scan'),
      snapshotRoot: snapshot,
      files: ['src/app.ts'],
      tempDir: temp,
      normalize: (_file, range) => Promise.resolve(`line ${String(range.startLine)}`),
      ownerOf: () => ({ adapterId: 'js-ts', coverageTier: 3 }),
    });
    expect(scan.version).toBe('1.30.2');
    expect(scan.ruleset).toBe(await rulesetVersion(rules));
    expect(
      scan.findings.map((f) => [f.kind, f.title, f.location.file, f.location.startLine]),
    ).toEqual([['taint', 'Test sink', 'src/app.ts', 2]]);
    expect(await readdir(temp)).toEqual([]);
  });
});

describe('FR-TAINT-01: an Opengrep failure is reported, without its output', () => {
  const runAs = async (mode: string) => {
    await put({ 'src/app.ts': 'export {};\n' });
    return runOpengrep({
      tool: fake(mode),
      snapshotRoot: snapshot,
      files: ['src/app.ts'],
      workDir: work,
    });
  };

  it('fails when Opengrep exits with an error', async () => {
    await expect(runAs('fail')).rejects.toThrow(
      failsWith('TAINT_SCAN_FAILED', /^Opengrep exited with code 2\.$/),
    );
  });

  it('fails when Opengrep writes no report', async () => {
    await expect(runAs('no-report')).rejects.toThrow(
      failsWith('TAINT_SCAN_FAILED', /wrote no report/),
    );
  });

  it('fails when the report is not JSON, without quoting it', async () => {
    await expect(runAs('bad-json')).rejects.toThrow(
      failsWith('TAINT_SCAN_FAILED', /^The Opengrep report is not JSON\.$/),
    );
  });

  it('deletes its folder when the scan fails', async () => {
    await put({ 'src/app.ts': 'export {};\n' });
    const temp = await mkdtemp(path.join(base, 'temp-'));
    await expect(
      scanTaint({
        tool: fake('bad-json'),
        snapshotRoot: snapshot,
        files: ['src/app.ts'],
        tempDir: temp,
        normalize: () => Promise.resolve(''),
        ownerOf: () => undefined,
      }),
    ).rejects.toThrow(failsWith('TAINT_SCAN_FAILED', /not JSON/));
    expect(await readdir(temp)).toEqual([]);
  });

  it('reads the version Opengrep reports, and refuses anything else', async () => {
    expect(await opengrepVersion(fake('scan'), work)).toBe('1.30.2');
    await expect(opengrepVersion(fake('odd-version'), work)).rejects.toThrow(
      failsWith('TAINT_SCAN_FAILED', /something other than a version/),
    );
    expect(existsSync(path.join(work, 'version-home'))).toBe(true);
  });
});
