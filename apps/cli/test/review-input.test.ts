// `kawal scan --base --review-input <file>` (FR-AI-04): the model's input for a change is built in
// the scan, from the same checkout and the scan's own results. Runs against real git repositories;
// no model, no network.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG } from '@kawal/core';
import type { ScanResult } from '@kawal/core';
import { parseReviewInput } from '@kawal/review-input';

import { EXIT, runCli } from '../src/cli.ts';
import { gitDelta, gitPatch } from '../src/delta.ts';
import { buildChangeReviewInput } from '../src/review-input-file.ts';

vi.setConfig({ testTimeout: 60_000 });

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kawal-review-input-'));
  git('init', '-q', '-b', 'main');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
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

async function run(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(['scan', '--no-sandbox', ...args], {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    cwd: root,
  });
  return { code, stdout, stderr };
}

/** A base with two source files and a lock file, and a branch that edits them. */
async function change(): Promise<void> {
  await commit(
    {
      'src/a.ts': 'export const a = 1;\nexport const keep = true;\n',
      'src/b.ts': 'export const b = 1;\n',
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    },
    'base',
  );
  git('checkout', '-q', '-b', 'feature');
  await commit(
    {
      'src/a.ts': 'export const a = 2;\nexport const keep = true;\n',
      'pnpm-lock.yaml': 'lockfileVersion: 9\nchanged: true\n',
      '.env.local': 'TOKEN=abc123\n',
    },
    'change',
  );
}

describe('FR-AI-04: the scan can write the model input for a change', () => {
  it('writes no input when the secrets scan did not run, and changes nothing else (SEC-12)', async () => {
    await change();
    const file = path.join(root, '..', `review-input-${path.basename(root)}.json`);
    const plain = await run('--base', 'main', '--skip-tools', 'not needed in this test');
    const withInput = await run(
      '--base',
      'main',
      '--skip-tools',
      'not needed in this test',
      '--review-input',
      file,
    );
    expect(withInput.code).toBe(EXIT.ok);
    expect(withInput.stdout).toBe(plain.stdout);
    expect(withInput.stderr).toContain('no review input written: the secrets scan did not run');
    await expect(readFile(file, 'utf8')).rejects.toThrow();
  });

  it('writes the diff and the changed files in full, and leaves out lock and env files', async () => {
    await change();
    const delta = await gitDelta(root, 'main');
    const built = await buildChangeReviewInput({
      root,
      delta,
      patch: await gitPatch(root, delta.mergeBase, 8),
      result: { findings: [] } as unknown as ScanResult,
      config: DEFAULT_CONFIG,
      onDisk: new Set(delta.changed),
    });
    const input = parseReviewInput(JSON.parse(JSON.stringify(built)));
    expect(input).toBeDefined();
    const chunk = input?.chunks[0];
    expect(chunk?.files.map((f) => f.path)).toEqual(['src/a.ts']);
    expect(chunk?.files[0]?.numbered).toBe(
      '   1  export const a = 2;\n   2  export const keep = true;\n   3  ',
    );
    expect(chunk?.diff).toContain('-export const a = 1;');
    expect(chunk?.diff).toContain('+export const a = 2;');
    expect(chunk?.diff).not.toContain('abc123');
    expect(input?.notReviewed).toEqual([
      { path: '.env.local', reason: 'env_file' },
      { path: 'pnpm-lock.yaml', reason: 'skipped' },
    ]);
  });

  it('leaves the verdict and exit code alone when the review input cannot be written', async () => {
    await change();
    const plain = await run('--base', 'main', '--skip-tools', 'not needed in this test');
    const file = path.join(root, 'no-such-dir', 'out.json');
    const failed = await run(
      '--base',
      'main',
      '--skip-tools',
      'not needed in this test',
      '--review-input',
      file,
    );
    expect(failed.code).toBe(plain.code);
    expect(failed.stdout).toBe(plain.stdout);
    // Without the secrets tool (--skip-tools) no input is written at all (SEC-12); either way the
    // verdict and output are those of a plain scan.
    expect(failed.stderr).toMatch(/could not write the review input|the secrets scan did not run/u);
    await expect(readFile(file, 'utf8')).rejects.toThrow();
  });

  it('needs --base', async () => {
    await change();
    const { code, stderr } = await run('--review-input', path.join(root, 'out.json'));
    expect(code).toBe(EXIT.usage);
    expect(stderr).toContain('--review-input needs --base');
  });
});

describe('FR-AI-04: the scan decides what the model never sees and what it sees first', () => {
  it('hides the lines of a secret finding and orders chunks by the risk ranking', async () => {
    await commit(
      { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 1;\n' },
      'base',
    );
    git('checkout', '-q', '-b', 'feature');
    await commit(
      {
        'src/a.ts': 'export const a = 2;\n',
        'src/b.ts': 'export const b = 2;\n',
        'src/config.ts': 'export const key = "sk_live_0123456789abcdef";\n',
      },
      'change',
    );
    const delta = await gitDelta(root, 'main');
    const patch = await gitPatch(root, delta.mergeBase, 8);
    const result = {
      findings: [
        {
          kind: 'secret',
          location: { file: 'src/config.ts', startLine: 1, endLine: 1 },
          evidence: [],
        },
      ],
      facts: {
        risk: {
          areas: [
            { path: 'src/b.ts', score: 90, reasons: [] },
            { path: 'src/a.ts', score: 5, reasons: [] },
          ],
        },
      },
    } as unknown as ScanResult;
    const input = await buildChangeReviewInput({
      root,
      delta,
      patch,
      result,
      config: DEFAULT_CONFIG,
      onDisk: new Set(['src/a.ts', 'src/b.ts', 'src/config.ts']),
    });
    expect(input.chunks[0]?.files.map((f) => f.path)).toEqual([
      'src/b.ts',
      'src/a.ts',
      'src/config.ts',
    ]);
    // The secret line is hidden; the file is still in the review, and the hiding is reported.
    expect(JSON.stringify(input)).not.toContain('sk_live');
    expect(input.chunks[0]?.files[2]?.numbered).toContain('[secret redacted]');
    expect(input.redacted).toEqual([{ path: 'src/config.ts', lines: 1 }]);
    expect(input.notReviewed).toEqual([]);
  });
});

describe('SEC-12: no secret the scan found reaches the model input', () => {
  it('hides a secret on a removed line, using the base scan, when the replacement holds none', async () => {
    await commit({ 'src/config.ts': 'export const key = "sk_live_0123456789abcdef";\n' }, 'base');
    git('checkout', '-q', '-b', 'feature');
    await commit({ 'src/config.ts': 'export const key = process.env.KEY;\n' }, 'change');
    const delta = await gitDelta(root, 'main');
    const input = await buildChangeReviewInput({
      root,
      delta,
      patch: await gitPatch(root, delta.mergeBase, 8),
      result: { findings: [] } as unknown as ScanResult,
      baseResult: {
        findings: [
          {
            kind: 'secret',
            location: { file: 'src/config.ts', startLine: 1, endLine: 1 },
            evidence: [],
          },
        ],
      } as unknown as ScanResult,
      config: DEFAULT_CONFIG,
      onDisk: new Set(['src/config.ts']),
    });
    expect(JSON.stringify(input)).not.toContain('sk_live');
    expect(input.chunks[0]?.diff).toContain(
      '-[secret redacted]\n+export const key = process.env.KEY;',
    );
  });

  it('hides every repeat of a secret, not only the first place it was found', async () => {
    await commit({ 'src/a.ts': 'export const a = 1;\n' }, 'base');
    git('checkout', '-q', '-b', 'feature');
    const key = 'sk_live_0123456789abcdef';
    await commit(
      {
        'src/a.ts': `export const a = "${key}";\n`,
        'src/b.ts': `export const ok = 1;\nexport const b = "${key}";\n`,
      },
      'change',
    );
    const delta = await gitDelta(root, 'main');
    const input = await buildChangeReviewInput({
      root,
      delta,
      patch: await gitPatch(root, delta.mergeBase, 8),
      result: {
        findings: [
          {
            kind: 'secret',
            location: { file: 'src/a.ts', startLine: 1, endLine: 1 },
            evidence: [{ analyzer: 'secrets', data: { otherLocations: ['src/b.ts:2'] } }],
          },
        ],
      } as unknown as ScanResult,
      config: DEFAULT_CONFIG,
      onDisk: new Set(['src/a.ts', 'src/b.ts']),
    });
    expect(JSON.stringify(input)).not.toContain('sk_live');
    expect(input.redacted).toEqual([
      { path: 'src/a.ts', lines: 1 },
      { path: 'src/b.ts', lines: 1 },
    ]);
  });

  it('sends nothing of a file left out by paths.exclude, not even its diff', async () => {
    await commit({ 'src/a.ts': 'export const a = 1;\n', 'legacy/x.ts': 'old\n' }, 'base');
    git('checkout', '-q', '-b', 'feature');
    await commit(
      { 'src/a.ts': 'export const a = 2;\n', 'legacy/x.ts': 'const t = "unscanned-text";\n' },
      'change',
    );
    const delta = await gitDelta(root, 'main');
    const input = await buildChangeReviewInput({
      root,
      delta,
      patch: await gitPatch(root, delta.mergeBase, 8),
      result: { findings: [] } as unknown as ScanResult,
      config: { ...DEFAULT_CONFIG, paths: { exclude: ['legacy/**'] } },
      onDisk: new Set(['src/a.ts', 'legacy/x.ts']),
    });
    expect(JSON.stringify(input)).not.toContain('legacy/x.ts');
    expect(JSON.stringify(input)).not.toContain('unscanned-text');
    expect(input.chunks[0]?.files.map((f) => f.path)).toEqual(['src/a.ts']);
  });
});
