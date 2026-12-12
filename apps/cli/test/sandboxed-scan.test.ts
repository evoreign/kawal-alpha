// End to end: `kawal scan` runs the analyze stage in the hardened-Docker sandbox by default, with
// the advisory snapshot mounted read-only. It must print what `--no-sandbox` prints, plus what
// needs the image: the secrets check (gitleaks). Needs Docker and the analyze image
// (`pnpm images:build`); skips with a message otherwise.
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { validateScanResult } from '@kawal/core';
import type { ScanResult } from '@kawal/core';

import { EXIT, runCli } from '../src/cli.ts';
import { DEFAULT_ANALYZE_IMAGE } from '../src/sandboxed.ts';
import { writeFixtureSnapshot } from './osv-snapshot.ts';

let advisoriesDir: string;
beforeAll(async () => {
  advisoriesDir = await mkdtemp(path.join(tmpdir(), 'kawal-sandbox-advisories-'));
  await writeFixtureSnapshot(advisoriesDir);
});
afterAll(async () => {
  await rm(advisoriesDir, { recursive: true, force: true });
});

const available =
  spawnSync('docker', ['image', 'inspect', DEFAULT_ANALYZE_IMAGE], { stdio: 'ignore' }).status ===
  0;
if (!available) {
  process.stderr.write(
    `Skipping sandboxed scan tests: Docker or the ${DEFAULT_ANALYZE_IMAGE} image is missing. Run \`pnpm images:build\`.\n`,
  );
}

// Synthetic secrets in the shape of gitleaks' generic-api-key rule. They are joined at run time so
// this file holds no secret-looking literal for scanners of this repository to flag.
const FIRST_PLANTED = ['kawal', 'test', 'Qx7mPfNsHdBjYcGeKzTvLrWa'].join('-');
const SECOND_PLANTED = ['kawal', 'test', 'Hn4cWzRkTbLqVyMdGsJpXfEa'].join('-');

const CHECKOUT: Record<string, string> = {
  // lodash 4.17.15 is vulnerable in the test advisory snapshot, so both modes report a finding.
  'package.json':
    '{ "name": "demo", "dependencies": { "express": "4.19.2", "lodash": "4.17.15" } }\n',
  'src/app.ts': "import express from 'express';\nexport const app = express();\n",
  'src/routes/user.ts': 'export const get = (id: string) => id;\n',
  // Two secrets the repository tries to hide from gitleaks: an allowlist covering every path in its
  // own gitleaks config, an inline allow comment, and ignore-list entries. The entries name the
  // checkout's sandbox path, so they would hide both secrets if gitleaks scanned the checkout in
  // place; they can't match the copies Kawal scans, which sit in a randomly named /tmp folder.
  // That the ignore file is never copied is checked in packages/secrets/src/gitleaks.test.ts.
  // Kawal must report both.
  'src/config.ts': [
    'export const port = 3000;',
    `export const JWT_SECRET = '${FIRST_PLANTED}';`,
    `export const API_TOKEN = '${SECOND_PLANTED}'; // gitleaks:allow`,
    '',
  ].join('\n'),
  '.gitleaksignore':
    '/snapshot/src/config.ts:generic-api-key:2\n/snapshot/src/config.ts:generic-api-key:3\n',
  '.gitleaks.toml': "[extend]\nuseDefault = true\n\n[allowlist]\npaths = ['''.*''']\n",
  // Three SQL injections the repository tries to hide from Opengrep: a nosemgrep comment, the file
  // listed in its .semgrepignore and .gitignore, a test/ folder (which Opengrep skips by default),
  // and a NUL byte (which makes Opengrep skip the whole file). Kawal must report all three.
  'src/db.ts':
    "export const find = (db, a) => db.query(`SELECT * FROM t WHERE a = '${a}'`); // nosemgrep\n",
  'src/nul.ts':
    "// harmless \u0000\nexport const count = (db, a) => db.query(`SELECT count(*) FROM t WHERE a = '${a}'`);\n",
  'test/seed.ts': "export const seed = (db, n) => db.query(`INSERT INTO t VALUES ('${n}')`);\n",
  '.semgrepignore': 'src/db.ts\ntest/\n',
  '.gitignore': 'src/db.ts\n',
  '.kawal.yml': 'version: 1\npaths:\n  exclude: ["docs/**"]\n',
  'docs/notes.md': '# notes\n',
};

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kawal-sandboxed-'));
  for (const [name, content] of Object.entries(CHECKOUT)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  // The stage runs as "nobody" and reads the checkout through a read-only mount.
  for (const dir of [
    root,
    path.join(root, 'src'),
    path.join(root, 'src/routes'),
    path.join(root, 'test'),
    path.join(root, 'docs'),
  ]) {
    await chmod(dir, 0o755);
  }
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function run(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli([...args, '--advisories-dir', advisoriesDir], {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    cwd: root,
  });
  return { code, stdout, stderr };
}

/** What needs the analyze image: the secrets and code checks. */
const IMAGE_ANALYZERS = new Set(['secrets', 'taint']);
const IMAGE_KINDS = new Set(['secret', 'taint']);

/** The result without what needs the analyze image. */
const withoutImageChecks = (result: ScanResult) => ({
  ...result,
  analyzers: result.analyzers?.filter((analyzer) => !IMAGE_ANALYZERS.has(analyzer.id)),
  findings: result.findings.filter((finding) => !IMAGE_KINDS.has(finding.kind)),
});

describe.skipIf(!available)(
  'SEC-02: kawal scan runs the analysis in the sandbox by default',
  () => {
    it('gives the --no-sandbox result, dependency findings included, plus secrets and code', async () => {
      const sandboxed = await run('scan');
      expect([sandboxed.code, sandboxed.stderr]).toEqual([
        EXIT.gateFailed,
        'kawal: gate failed: 2 block, 4 warn, 0 info.\n',
      ]);
      const result = JSON.parse(sandboxed.stdout) as ScanResult;
      expect(validateScanResult(result).ok).toBe(true);
      // The advisory snapshot reached the stage through the read-only /data mount.
      expect(result.findings.filter((f) => f.kind === 'dep_cve').map((f) => f.advisories)).toEqual([
        ['CVE-2021-23337', 'GHSA-35jh-r3h4-6jhm'],
      ]);
      expect(result.analyzers).toEqual([
        { id: 'authz', status: 'ran' },
        { id: 'dependencies', tool: 'osv', status: 'ran' },
        { id: 'injection', status: 'ran' },
        { id: 'reachability', status: 'ran' },
        { id: 'secrets', tool: 'gitleaks', version: '8.30.1', status: 'ran' },
        {
          id: 'taint',
          tool: 'opengrep',
          version: '1.30.2',
          ruleset: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
          status: 'ran',
        },
      ]);
      const inProcess = await run('scan', '--no-sandbox');
      expect(inProcess.stderr).toBe(
        'kawal: secrets not checked: gitleaks runs only in the sandbox image, and this scan used --no-sandbox.\n' +
          'kawal: taint not checked: Opengrep runs only in the sandbox image, and this scan used --no-sandbox.\n' +
          'kawal: gate passed: 0 block, 1 warn, 0 info.\n',
      );
      expect(withoutImageChecks(result)).toEqual(
        withoutImageChecks(JSON.parse(inProcess.stdout) as ScanResult),
      );
    }, 120_000);

    it('FR-TAINT-01: finds code issues the repository hides from Opengrep', async () => {
      const result = JSON.parse((await run('scan')).stdout) as ScanResult;
      expect(
        result.findings
          .filter((f) => f.kind === 'taint')
          .map((f) => [f.location.file, f.location.startLine, f.evidence[0].ruleId])
          .toSorted((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
      ).toEqual([
        ['src/db.ts', 1, 'js-ts.sql-injection.string-built-query'],
        ['src/nul.ts', 2, 'js-ts.sql-injection.string-built-query'],
        ['test/seed.ts', 1, 'js-ts.sql-injection.string-built-query'],
      ]);
    }, 120_000);

    it('FR-SEC-01: finds secrets the repository hides from gitleaks', async () => {
      const result = JSON.parse((await run('scan')).stdout) as ScanResult;
      expect(
        result.findings
          .filter((f) => f.kind === 'secret')
          .toSorted((a, b) => a.location.startLine - b.location.startLine)
          .map((f) => [f.location.file, f.location.startLine, f.evidence[0].ruleId]),
      ).toEqual([
        ['src/config.ts', 2, 'generic-api-key'],
        ['src/config.ts', 3, 'generic-api-key'],
      ]);
    }, 120_000);

    it('FR-SEC-02: prints no secret value, or any 8 characters of one', async () => {
      const { stdout, stderr } = await run('scan');
      expect(stdout).toContain('"kind": "secret"');
      for (const secret of [FIRST_PLANTED, SECOND_PLANTED]) {
        // The shared "kawal-test-" start is skipped: the preview shows up to 4 characters.
        for (let i = 'kawal-test-'.length; i + 8 <= secret.length; i += 1) {
          expect(stdout + stderr).not.toContain(secret.slice(i, i + 8));
        }
      }
    }, 120_000);

    it('reports a missing image with the command that builds it', async () => {
      const result = await run('scan', '--sandbox-image', 'kawal-analyze:does-not-exist');
      expect(result.code).toBe(EXIT.internalError);
      expect(result.stderr).toContain('SANDBOX_IMAGE_MISSING');
      expect(result.stderr).toContain('pnpm images:build');
    });
  },
);
