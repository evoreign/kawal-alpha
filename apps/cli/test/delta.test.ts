// `kawal scan --base` (FR-COST-01, FR-SCA-04, FR-SEC-01): only the files a change touched are
// scanned, and each finding is new or baseline. Runs against real git repositories, with the
// fixture advisory snapshot (lodash 4.17.15 and axios 0.21.1 are vulnerable in it). The secrets
// test needs Docker and the analyze image and skips otherwise.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { validateScanResult } from '@kawal/core';
import type { ScanResult } from '@kawal/core';

import { EXIT, runCli, scanDelta } from '../src/cli.ts';
import { gitDelta } from '../src/delta.ts';
import { listRepoFiles } from '../src/repo-files.ts';
import { DEFAULT_ANALYZE_IMAGE } from '../src/sandboxed.ts';
import { writeFixtureSnapshot } from './osv-snapshot.ts';

const SANDBOXED =
  spawnSync('docker', ['image', 'inspect', DEFAULT_ANALYZE_IMAGE], { stdio: 'ignore' }).status ===
  0;

// Each scan starts the adapters (WebAssembly parsers), which is slow when the machine is busy.
vi.setConfig({ testTimeout: 60_000 });

let advisoriesDir: string;
beforeAll(async () => {
  advisoriesDir = await mkdtemp(path.join(tmpdir(), 'kawal-delta-advisories-'));
  await writeFixtureSnapshot(advisoriesDir);
});
afterAll(async () => {
  await rm(advisoriesDir, { recursive: true, force: true });
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kawal-delta-'));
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

async function files(entries: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(entries)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
}

async function commit(entries: Record<string, string>, message: string): Promise<void> {
  await files(entries);
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

async function scan(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(
    [
      'scan',
      ...(SANDBOXED && args.includes('--sandbox') ? [] : ['--no-sandbox']),
      ...args.filter((arg) => arg !== '--sandbox'),
      '--advisories-dir',
      advisoriesDir,
    ],
    {
      stdout: { write: (text: string) => (stdout += text) },
      stderr: { write: (text: string) => (stderr += text) },
      cwd: root,
    },
  );
  return { code, stderr, result: stdout === '' ? undefined : (JSON.parse(stdout) as ScanResult) };
}

/** A policy that blocks vulnerable dependencies a change adds. */
const NEW_DEPS_BLOCK = 'version: 1\ngate:\n  block:\n    - "new && kind == \'dep_cve\'"\n';

const ALL_DEPS_BLOCK = 'version: 1\ngate:\n  block:\n    - "kind == \'dep_cve\'"\n';

/** Orders rows by their first cell. */
const byFirst = (a: unknown[], b: unknown[]) => (String(a[0]) < String(b[0]) ? -1 : 1);

const manifest = (dependencies: Record<string, string>) =>
  `${JSON.stringify({ name: 'demo', dependencies }, null, 2)}\n`;

/** main: a vulnerable lodash and two source files; then a feature branch. */
async function repository(extra: Record<string, string> = {}): Promise<string> {
  await commit(
    {
      'package.json': manifest({ lodash: '4.17.15' }),
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
      ...extra,
    },
    'base',
  );
  const mergeBase = git('rev-parse', 'HEAD');
  git('checkout', '-q', '-b', 'feature');
  return mergeBase;
}

const depStatuses = (result: ScanResult | undefined) =>
  (result?.findings ?? [])
    .filter((f) => f.kind === 'dep_cve')
    .map((f) => [
      (f.evidence[0].data as { package?: string } | undefined)?.package,
      f.status,
      f.introducedBy,
    ]);

describe('FR-COST-01: kawal scan --base scans only what changed', () => {
  it('scans the changed files, and records the merge base', async () => {
    const mergeBase = await repository();
    await commit({ 'src/b.ts': 'export const b = 2;\n' }, 'change b');
    await files({ 'src/new.ts': 'export const n = 1;\n' }); // untracked: also part of the change
    const { code, stderr, result } = await scan('--base', 'main');
    expect(code).toBe(EXIT.ok);
    expect(validateScanResult(result).ok).toBe(true);
    expect(result).toMatchObject({ files: 2, delta: { mergeBase } });
    expect(stderr).toContain(
      `kawal: scanning 2 changed files since ${mergeBase.slice(0, 12)} (merge base with main).\n`,
    );
  });

  it('measures from the merge base, so commits on main since then are not part of the change', async () => {
    const mergeBase = await repository();
    await commit({ 'src/b.ts': 'export const b = 2;\n' }, 'change b');
    git('checkout', '-q', 'main');
    await commit({ 'src/a.ts': 'export const a = 2;\n' }, 'main moves on');
    git('checkout', '-q', 'feature');
    const { result } = await scan('--base', 'main');
    expect(result).toMatchObject({ files: 1, delta: { mergeBase } });
  });

  it('refuses a base it cannot find, instead of scanning less', async () => {
    await repository();
    // The second looks like a git option: it must never reach git as one.
    for (const base of ['no-such-branch', '--output=x']) {
      const { code, stderr, result } = await scan(`--base=${base}`);
      expect([code, result]).toEqual([EXIT.internalError, undefined]);
      expect(stderr).toContain('DELTA_BASE_UNKNOWN');
    }
  });

  it('refuses a folder that is not a git checkout', async () => {
    await rm(path.join(root, '.git'), { recursive: true, force: true });
    await files({ 'src/a.ts': 'export {};\n' });
    const { code, stderr } = await scan('--base', 'main');
    expect(code).toBe(EXIT.internalError);
    expect(stderr).toContain('DELTA_BASE_UNKNOWN');
  });
});

describe('FR-SCA-04: dependencies are checked only when a manifest or lockfile changed', () => {
  it('skips the dependency check, and says why, when no dependency file changed', async () => {
    await repository();
    await commit({ 'src/b.ts': 'export const b = 2;\n' }, 'change b');
    const { result } = await scan('--base', 'main');
    expect(result?.analyzers?.find((a) => a.id === 'dependencies')).toEqual({
      id: 'dependencies',
      tool: 'osv',
      status: 'skipped',
      reason: 'no manifest or lockfile changed',
    });
    expect(result?.findings).toEqual([]);
  });

  it('marks a vulnerable package the change adds as new, and one already there as baseline', async () => {
    await repository();
    await commit({ 'package.json': manifest({ axios: '0.21.1', lodash: '4.17.15' }) }, 'add axios');
    const { result } = await scan('--base', 'main');
    expect(result?.analyzers?.find((a) => a.id === 'dependencies')?.status).toBe('ran');
    expect(depStatuses(result).toSorted(byFirst)).toEqual([
      ['axios', 'new', 'pr'],
      ['lodash', 'baseline', 'base'],
    ]);
  });

  it('checks a change to the lockfile alone, through the unchanged package.json', async () => {
    const lock = (axios: string) =>
      `${JSON.stringify(
        {
          name: 'demo',
          lockfileVersion: 3,
          packages: {
            '': { name: 'demo', dependencies: { axios: '^0.21.0', lodash: '^4.17.0' } },
            'node_modules/axios': { version: axios },
            'node_modules/lodash': { version: '4.17.15' },
          },
        },
        null,
        2,
      )}\n`;
    await commit(
      {
        'package.json': manifest({ axios: '^0.21.0', lodash: '^4.17.0' }),
        'package-lock.json': lock('0.21.4'),
        'src/a.ts': 'export const a = 1;\n',
      },
      'base',
    );
    git('checkout', '-q', '-b', 'feature');
    await commit({ 'package-lock.json': lock('0.21.1') }, 'move axios to a vulnerable version');
    const { result } = await scan('--base', 'main');
    expect(result?.analyzers?.find((a) => a.id === 'dependencies')?.status).toBe('ran');
    expect(depStatuses(result).toSorted(byFirst)).toEqual([
      ['axios', 'new', 'pr'],
      ['lodash', 'baseline', 'base'],
    ]);
  });

  it('lets a gate rule block only what the change introduced', async () => {
    await repository({ '.kawal.yml': NEW_DEPS_BLOCK });
    await commit({ 'package.json': manifest({ axios: '0.21.1', lodash: '4.17.15' }) }, 'add axios');
    const { code, result } = await scan('--base', 'main');
    expect(code).toBe(EXIT.gateFailed);
    expect(
      result?.findings
        .map((f) => [(f.evidence[0].data as { package?: string } | undefined)?.package, f.tier])
        .toSorted(byFirst),
    ).toEqual([
      ['axios', 'block'],
      ['lodash', 'warn'],
    ]);
  });

  it('D3: a change scan with only a baseline block finding exits 0', async () => {
    await repository({ '.kawal.yml': ALL_DEPS_BLOCK });
    await commit({ 'package.json': manifest({ axios: '0.21.4', lodash: '4.17.15' }) }, 'touch');
    const { code, result, stderr } = await scan('--base', 'main');
    expect(result?.findings.map((f) => [f.status, f.tier])).toEqual([['baseline', 'block']]);
    expect(code).toBe(EXIT.ok);
    expect(stderr).toContain('kawal: gate passed: 1 block');
  });

  it('D3: a change scan with a new block finding still fails', async () => {
    await repository({ '.kawal.yml': ALL_DEPS_BLOCK });
    await commit({ 'package.json': manifest({ axios: '0.21.1', lodash: '4.17.15' }) }, 'add axios');
    const { code, result } = await scan('--base', 'main');
    expect(result?.findings.map((f) => [f.status, f.tier]).toSorted()).toEqual([
      ['baseline', 'block'],
      ['new', 'block'],
    ]);
    expect(code).toBe(EXIT.gateFailed);
  });

  it('FR-APP-08: judges a change by the policy of its base, not its own', async () => {
    await repository({ '.kawal.yml': NEW_DEPS_BLOCK });
    await commit(
      {
        'package.json': manifest({ axios: '0.21.1', lodash: '4.17.15' }),
        // The change tries to drop the rule and to exclude the manifest from the scan.
        '.kawal.yml': 'version: 1\npaths:\n  exclude: ["package.json"]\n',
      },
      'add axios and loosen the policy',
    );
    const { code, stderr } = await scan('--base', 'main');
    expect(code).toBe(EXIT.gateFailed);
    expect(stderr).toContain(
      "kawal: this change edits .kawal.yml; the base's policy is used, and the edits apply after merge.\n",
    );
  });

  it('is byte-identical across runs (NFR-01)', async () => {
    await repository();
    await commit({ 'package.json': manifest({ axios: '0.21.1', lodash: '4.17.15' }) }, 'add axios');
    const first = await scan('--base', 'main');
    expect((await scan('--base', 'main')).result).toEqual(first.result);
  });
});

describe.skipIf(!SANDBOXED)('FR-SEC-01: secrets in the change are flagged as new', () => {
  // Joined at run time, so this file holds no secret-looking literal (see sandboxed-scan.test.ts).
  const OLD = ['kawal', 'test', 'Qx7mPfNsHdBjYcGeKzTvLrWa'].join('-');
  const ADDED = ['kawal', 'test', 'Hn4cWzRkTbLqVyMdGsJpXfEa'].join('-');

  it('reports a secret the change adds as new, and one that was already there as baseline', async () => {
    await repository();
    await commit({ 'src/config.ts': `export const API_TOKEN = '${OLD}';\n` }, 'old secret');
    git('checkout', '-q', 'main');
    git('merge', '-q', 'feature');
    git('checkout', '-q', 'feature');
    await commit(
      {
        'src/config.ts': `// moved down a line\nexport const API_TOKEN = '${OLD}';\nexport const JWT_SECRET = '${ADDED}';\n`,
      },
      'new secret',
    );
    const { result } = await scan('--sandbox', '--base', 'main');
    expect(
      result?.findings
        .filter((f) => f.kind === 'secret')
        .map((f) => [f.location.startLine, f.status])
        .toSorted(byFirst),
    ).toEqual([
      [2, 'baseline'],
      [3, 'new'],
    ]);
    expect(result?.analyzers?.find((a) => a.id === 'secrets')?.status).toBe('ran');
  }, 120_000);

  it('finds a secret in a minified bundle: new when the change adds it, baseline when it was there', async () => {
    await repository();
    await commit({ 'src/old.min.js': `var API_TOKEN="${OLD}";\n` }, 'old bundle');
    git('checkout', '-q', 'main');
    git('merge', '-q', 'feature');
    git('checkout', '-q', 'feature');
    await commit(
      {
        'src/old.min.js': `var API_TOKEN="${OLD}";var u=1;\n`,
        'src/new.min.js': `var JWT_SECRET='${ADDED}';\n`,
        // Installed dependencies are not scanned for secrets: listed, never checked, no finding.
        'node_modules/x/index.js': `var API_TOKEN="${ADDED}";\n`,
      },
      'bundles',
    );
    const { result } = await scan('--sandbox', '--base', 'main');
    expect(
      result?.findings
        .filter((f) => f.kind === 'secret')
        .map((f) => [f.location.file, f.status])
        .toSorted(byFirst),
    ).toEqual([
      ['src/new.min.js', 'new'],
      ['src/old.min.js', 'baseline'],
    ]);
    expect(result?.notAnalyzed?.counts).toEqual({ generated: 2, vendored: 1 });
    expect(result?.notAnalyzed?.files.map((f) => [f.path, f.reason])).toEqual([
      ['node_modules/x/index.js', 'vendored'],
      ['src/new.min.js', 'generated'],
      ['src/old.min.js', 'generated'],
    ]);
  }, 120_000);
});

describe.skipIf(!SANDBOXED)('FR-TAINT-01: a source file too large to analyze is listed', () => {
  const SHELL = "const { exec } = require('child_process');\nexec(`ls ${process.argv[2]}`);\n";
  /** Past Opengrep's 1,000,000-byte limit, with the issue first. */
  const padded = (code: string) => `${code}// ${'x'.repeat(1_000_100)}\n`;

  it('lists a padded source file, but not a lockfile, a JSON file or a binary over the limit', async () => {
    await repository();
    await commit(
      {
        'src/big.js': padded(SHELL),
        'src/small.js': SHELL,
        'package-lock.json': `{"pad":"${'x'.repeat(1_100_000)}"}\n`,
        'data/big.json': `{"pad":"${'x'.repeat(1_100_000)}"}\n`,
        'img/pic.png': `\u0089PNG\u0000\u0000${'\u0001'.repeat(1_100_000)}`,
      },
      'a padded file hides an issue',
    );
    const { result, stderr } = await scan('--sandbox', '--base', 'main');
    expect(result?.notAnalyzed?.counts).toEqual({ 'too-large': 1 });
    expect(result?.notAnalyzed?.files).toEqual([{ path: 'src/big.js', reason: 'too-large' }]);
    expect(stderr).toContain('kawal: 1 changed source file is over 1,000,000 bytes');
    // The analyzer still ran; the small copy of the issue shows the rules would have flagged it.
    expect(result?.analyzers?.find((a) => a.id === 'taint')?.status).toBe('ran');
    expect(result?.findings.filter((f) => f.kind === 'taint').map((f) => f.location.file)).toEqual([
      'src/small.js',
    ]);
    expect(validateScanResult(result).ok).toBe(true);
  }, 120_000);

  it('counts a file too large at the base but readable now as new, and says so', async () => {
    await repository({ 'src/big.js': padded('const a = 1;\n') });
    await commit({ 'src/big.js': SHELL }, 'shrink the file and add an issue');
    const { result, stderr } = await scan('--sandbox', '--base', 'main');
    expect(result?.notAnalyzed).toBeUndefined();
    expect(
      result?.findings.filter((f) => f.kind === 'taint').map((f) => [f.location.file, f.status]),
    ).toEqual([['src/big.js', 'new']]);
    expect(stderr).toContain('too large to analyze at the merge base and is readable now');
    expect(stderr).toContain('src/big.js');
  }, 120_000);
});

describe('ADR-013: --list-scope and --skip-tools', () => {
  it("lists the changed files in scope, after the base branch's paths", async () => {
    await repository({ '.kawal.yml': 'version: 1\npaths:\n  exclude: ["docs/**"]\n' });
    await commit(
      {
        'src/b.ts': 'export const b = 2;\n',
        'docs/notes.md': '# notes\n',
        'package.json': manifest({ lodash: '4.17.15', axios: '0.21.1' }),
      },
      'change',
    );
    await files({ 'src/new.ts': 'export const n = 1;\n' }); // untracked files are part of the change
    const { code, result } = await scan('--base', 'main', '--list-scope');
    expect(code).toBe(EXIT.ok);
    expect(result).toEqual({ files: ['package.json', 'src/b.ts', 'src/new.ts'] });
  });

  it('lists every file in scope for a full scan', async () => {
    await repository();
    const { result } = await scan('--list-scope');
    expect(result).toEqual({ files: ['package.json', 'src/a.ts', 'src/b.ts'] });
  });

  it('skips secrets and code rules with the given reason instead of the default note', async () => {
    await repository();
    await commit({ 'package.json': manifest({ lodash: '4.17.15', axios: '0.21.1' }) }, 'add axios');
    const { code, stderr, result } = await scan(
      '--base',
      'main',
      '--skip-tools',
      'only dependency files changed',
    );
    expect(code).toBe(EXIT.ok);
    expect(result?.analyzers?.find((a) => a.id === 'secrets')).toEqual({
      id: 'secrets',
      tool: 'gitleaks',
      status: 'skipped',
      reason: 'only dependency files changed',
    });
    expect(stderr).toContain('kawal: secrets not checked: only dependency files changed.\n');
    expect(stderr).not.toContain('--no-sandbox');
    // The dependency check itself still ran.
    expect(depStatuses(result).toSorted(byFirst)).toEqual([
      ['axios', 'new', 'pr'],
      ['lodash', 'baseline', 'base'],
    ]);
  });

  it('refuses --skip-tools without --no-sandbox, or with an empty or multi-line reason', async () => {
    const run = async (...args: string[]) => {
      let stderr = '';
      const code = await runCli(['scan', ...args], {
        stdout: { write: () => true },
        stderr: { write: (text: string) => (stderr += text) },
        cwd: root,
      });
      return { code, stderr };
    };
    for (const args of [
      ['--skip-tools', 'because'],
      ['--no-sandbox', '--skip-tools', ''],
      ['--no-sandbox', '--skip-tools', 'line one\nline two'],
      ['--disposable-vm', '--no-sandbox', '--skip-tools', 'because'],
    ]) {
      const { code, stderr } = await run(...args);
      expect([code, stderr]).toEqual([EXIT.usage, expect.stringContaining('--skip-tools needs')]);
    }
  });
});

describe('FR-AUTH-05: a change that removes a guard from a route', () => {
  const routes = (deleteGuard: string, extra = '') =>
    [
      "import { Router } from 'express';",
      'export const users = Router();',
      "users.get('/users', requireAuth, (req, res) => res.end());",
      "users.get('/users/:id', requireAuth, (req, res) => res.end());",
      `users.delete('/users/:id', ${deleteGuard}(req, res) => res.end());`,
      extra,
      '',
    ].join('\n');

  const authz = (result: ScanResult | undefined) =>
    (result?.findings ?? [])
      .filter((f) => f.kind === 'authz')
      .map((f) => [f.evidence[0].ruleId, f.location.startLine, f.status, f.tier]);

  it('reports the route that lost its guard, as new, and not also as missing a guard', async () => {
    await repository({ 'src/users.ts': routes('requireAuth, ') });
    await commit({ 'src/users.ts': routes('') }, 'drop the guard');
    const { result } = await scan('--base', 'main');
    expect(authz(result)).toEqual([['authz.guard-removed', 5, 'new', 'warn']]);
    // The scan also records the routes it found.
    expect(result?.facts?.routes?.map((r) => [r.method, r.path, r.guards])).toEqual([
      ['GET', '/users', ['requireAuth']],
      ['GET', '/users/:id', ['requireAuth']],
      ['DELETE', '/users/:id', []],
    ]);
  });

  it('reports a route that still lacks a guard its siblings have as already there, not new', async () => {
    await repository({ 'src/users.ts': routes('') });
    await commit({ 'src/users.ts': routes('', '// touched') }, 'touch the file');
    const { result } = await scan('--base', 'main');
    expect(authz(result)).toEqual([['authz.missing-guard', 5, 'baseline', 'warn']]);
  });

  it('stays quiet when nothing lost a guard', async () => {
    await repository({ 'src/users.ts': routes('requireAuth, ') });
    await commit({ 'src/users.ts': routes('requireAuth, ', '// touched') }, 'touch the file');
    const { result } = await scan('--base', 'main');
    expect(authz(result)).toEqual([]);
  });
});

describe('FR-DIFF-01: a change scan reports what changed in the structure', () => {
  const routes = (deleteGuard: string, extra = '') =>
    [
      "import { Router } from 'express';",
      'export const users = Router();',
      "users.get('/users', requireAuth, (req, res) => res.end());",
      "users.get('/users/:id', requireAuth, (req, res) => res.end());",
      `users.delete('/users/:id', ${deleteGuard}(req, res) => res.end());`,
      extra,
      '',
    ].join('\n');
  const entries = (result: ScanResult | undefined) =>
    (result?.facts?.diff?.entries ?? []).map((e) => [e.kind, e.subject]);

  it('FR-DIFF-02: a lost guard is one finding and one entry that names it', async () => {
    await repository({ 'src/users.ts': routes('requireAuth, ') });
    await commit({ 'src/users.ts': routes('') }, 'drop the guard');
    const { result } = await scan('--base', 'main');
    const authz = (result?.findings ?? []).filter((f) => f.kind === 'authz');
    expect(authz).toHaveLength(1);
    expect(entries(result)).toEqual([['guard_removed', 'DELETE /users/:id']]);
    expect(result?.facts?.diff?.entries[0]?.findingFingerprint).toBe(authz[0]?.fingerprint);
    expect(result?.facts?.diff?.entries[0]).toMatchObject({
      before: 'requireAuth',
      after: '',
      file: 'src/users.ts',
      line: 5,
    });
  });

  it('FR-DIFF-02: a new route is reported as added', async () => {
    await repository({ 'src/users.ts': routes('requireAuth, ') });
    await commit(
      {
        'src/users.ts': routes(
          'requireAuth, ',
          "users.get('/me', requireAuth, (req, res) => res.end());",
        ),
      },
      'add a route',
    );
    const { result } = await scan('--base', 'main');
    expect(entries(result)).toEqual([['route_added', 'GET /me']]);
  });

  it('FR-DIFF-05: a version bump and a new package are dependency entries', async () => {
    await repository();
    await commit({ 'package.json': manifest({ lodash: '4.17.21', express: '4.19.2' }) }, 'bump');
    const { result } = await scan('--base', 'main');
    expect(entries(result)).toEqual([
      ['dependency_added', 'express (npm)'],
      ['dependency_version_changed', 'lodash (npm)'],
    ]);
    expect(result?.facts?.dependencies?.packages.map((p) => [p.name, p.version])).toEqual([
      ['express', '4.19.2'],
      ['lodash', '4.17.21'],
    ]);
  });

  it('FR-DIFF-01: a change with nothing structural has no diff, and a full scan never has one', async () => {
    await repository();
    await commit({ 'src/a.ts': 'export const a = 2;\n' }, 'edit');
    expect((await scan('--base', 'main')).result?.facts?.diff).toBeUndefined();
    expect((await scan()).result?.facts?.diff).toBeUndefined();
  });

  it('NFR-01: the same change gives the same diff bytes', async () => {
    await repository();
    await commit({ 'package.json': manifest({ lodash: '4.17.21', express: '4.19.2' }) }, 'bump');
    const first = (await scan('--base', 'main')).result?.facts?.diff;
    const second = (await scan('--base', 'main')).result?.facts?.diff;
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});

describe('FR-RISK-01: a change scan ranks the functions the change touched', () => {
  const routes = (deleteBody: string) =>
    [
      "import { Router } from 'express';",
      'export const users = Router();',
      "users.get('/users', requireAuth, (req, res) => res.end());",
      "users.get('/users/:id', requireAuth, (req, res) => res.end());",
      `users.delete('/users/:id', (req, res) => ${deleteBody});`,
      '',
    ].join('\n');

  it('FR-RISK-03: scores only the handler whose lines changed, with the reasons', async () => {
    await repository({ 'src/users.ts': routes('res.end()') });
    await commit({ 'src/users.ts': routes('res.send("gone")') }, 'change one handler');
    const { result } = await scan('--base', 'main');
    const risk = result?.facts?.risk;
    expect(risk?.lineRangesKnown).toBe(true);
    // The handler is reached by a route with no guard, and the line the change edited is the one
    // the missing-guard finding sits on, so that finding counts as new (a warning: 20 points).
    expect(risk?.functions.map((f) => [f.startLine, f.signals.map((s) => s.name)])).toEqual([
      [5, ['route_reachable', 'public_route', 'has_finding']],
    ]);
    expect(risk?.functions[0]?.score).toBe(38);
    expect(risk?.areas[0]).toMatchObject({ path: 'src/users.ts', score: 38 });
    expect(risk?.areas[0]?.reasons).toEqual([
      'Route without the guard its siblings use (warn, new) at src/users.ts:5',
      'reached from DELETE /users/:id',
      'DELETE /users/:id: no guard found',
    ]);
  });

  it('FR-RISK-03: a new file counts as changed throughout', async () => {
    await repository();
    await commit({ 'src/users.ts': routes('res.end()') }, 'add the routes');
    const { result } = await scan('--base', 'main');
    expect(result?.facts?.risk?.functions.map((f) => f.startLine).toSorted()).toEqual([3, 4, 5]);
  });

  it('FR-RISK-01: a full scan has no risk ranking', async () => {
    await repository({ 'src/users.ts': routes('res.end()') });
    expect((await scan()).result?.facts?.risk).toBeUndefined();
  });
});

describe('FR-COST-01: the scan note names the base briefly', () => {
  it('shows a full commit ID given as the base in its short form, once', async () => {
    const mergeBase = await repository();
    await commit({ 'src/b.ts': 'export const b = 2;\n' }, 'change b');
    const { code, stderr } = await scan('--base', mergeBase);
    expect(code).toBe(EXIT.ok);
    expect(stderr).toContain(`(merge base with ${mergeBase.slice(0, 12)}).`);
    expect(stderr).not.toContain(mergeBase);
  });
});

describe('NFR-04: the merge base and the change run at the same time, with the same result', () => {
  it('gives byte-identical results run twice, with no parser-loading clash', async () => {
    await repository({ '.kawal.yml': NEW_DEPS_BLOCK });
    await commit(
      {
        'package.json': manifest({ lodash: '4.17.15', axios: '0.21.1' }),
        'src/b.ts': 'export const b = 2;\n',
      },
      'add axios',
    );
    const first = await scan('--base', 'main', '--timings');
    const second = await scan('--base', 'main');
    expect(first.code).toBe(EXIT.gateFailed);
    expect(JSON.stringify(second.result)).toBe(JSON.stringify(first.result));
    expect(first.stderr).not.toContain('Incompatible');
    expect(first.stderr).toContain('"base.scan"');
    expect(depStatuses(first.result).toSorted(byFirst)).toEqual([
      ['axios', 'new', 'pr'],
      ['lodash', 'baseline', 'base'],
    ]);
  });
});

describe('FR-SEC-01: a change to a file the code checks leave out is still recorded', () => {
  it('FR-UX-03: lists a changed node_modules file and a minified bundle, and not an unchanged one', async () => {
    await repository({ 'node_modules/old/index.js': 'module.exports = 1;\n' });
    await commit(
      {
        'src/vendor.min.js': 'var a=1;\n',
        'src/node_modules/db/index.js': 'module.exports = 2;\n',
        'node_modules/new/index.js': 'module.exports = 3;\n',
        'src/b.ts': 'export const b = 2;\n',
      },
      'add files',
    );
    const { result, stderr } = await scan('--base', 'main');
    expect(result?.notAnalyzed).toEqual({
      counts: { generated: 1, vendored: 2 },
      files: [
        { path: 'node_modules/new/index.js', reason: 'vendored' },
        { path: 'src/node_modules/db/index.js', reason: 'vendored' },
        { path: 'src/vendor.min.js', reason: 'generated' },
      ],
    });
    expect(result?.files).toBe(1);
    expect(stderr).toContain(
      'kawal: 1 changed minified file was checked for secrets only: src/vendor.min.js.\n',
    );
    expect(stderr).toContain(
      'kawal: 2 changed files in a folder of installed dependencies were not checked: node_modules/new/index.js, src/node_modules/db/index.js.\n',
    );
  });
});

describe('FR-SEC-01: the base run reads no file in a folder of installed dependencies', () => {
  it('passes them to the base run apart from its files, as the head run gets them', async () => {
    await repository({ 'node_modules/x/index.js': 'module.exports = 1;\n' });
    await commit(
      {
        'node_modules/x/index.js': 'module.exports = 2;\n',
        'src/a.ts': 'export const a = 2;\n',
      },
      'change',
    );
    const delta = await gitDelta(root, 'main');
    const empty = {
      schemaVersion: 1,
      kawalVersion: '0.0.0',
      config: { source: null, hash: '0'.repeat(64) },
      advisorySnapshotId: null,
      files: 0,
      delta: { mergeBase: delta.mergeBase },
      adapters: [],
      findings: [],
    } as ScanResult;
    const jobs: { head: boolean; files: readonly string[]; vendored?: readonly string[] }[] = [];
    await scanDelta(
      root,
      'main',
      delta,
      {
        files: (await listRepoFiles(root)).files,
        config: { version: 1 },
        configSource: null,
        advisories: false,
      },
      (at, job) => {
        jobs.push({
          head: at === root,
          files: job.files,
          ...(job.vendoredFiles === undefined ? {} : { vendored: job.vendoredFiles }),
        });
        return Promise.resolve(empty);
      },
      { stdout: { write: () => undefined }, stderr: { write: () => undefined }, cwd: root },
    );
    const base = jobs.find((job) => !job.head);
    const head = jobs.find((job) => job.head);
    expect(base).toMatchObject({ files: ['src/a.ts'], vendored: ['node_modules/x/index.js'] });
    expect(head).toMatchObject({ files: ['src/a.ts'], vendored: ['node_modules/x/index.js'] });
  });
});
