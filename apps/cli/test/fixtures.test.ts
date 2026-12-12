// Every fixture's answer key (expected.json) is valid and points at real code, and `kawal scan`
// on the fixture reports what the key expects: the scan metadata, every seeded vulnerability of the
// kinds Kawal analyzes so far (recall), and nothing on the safe look-alikes (precision). Fixtures
// are read as files only, never imported or run (fixtures/AGENTS.md). Scans run in the sandbox
// when the analyze image is built, since secrets are checked only there; otherwise in-process.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { validateFixtureExpectations } from '@kawal/core';
import type { FixtureExpectations, ScanResult, Span } from '@kawal/core';

import { EXIT, runCli } from '../src/cli.ts';
import { DEFAULT_ANALYZE_IMAGE } from '../src/sandboxed.ts';
import { writeFixtureSnapshot } from './osv-snapshot.ts';

const SANDBOXED =
  spawnSync('docker', ['image', 'inspect', DEFAULT_ANALYZE_IMAGE], { stdio: 'ignore' }).status ===
  0;
if (!SANDBOXED) {
  process.stderr.write(
    `Fixture scans run without the sandbox (Docker or the ${DEFAULT_ANALYZE_IMAGE} image is missing), so seeded secrets and code issues are not checked. Run \`pnpm images:build\`.\n`,
  );
}

/** Finding kinds Kawal reports today; seeded vulnerabilities of other kinds wait for their analyzer. */
const ANALYZED_KINDS = new Set(
  SANDBOXED
    ? ['dep_cve', 'secret', 'taint', 'iac', 'bug', 'authz', 'prompt_injection']
    : ['dep_cve', 'authz', 'prompt_injection'],
);
// An entry marked `analysis: review` needs a reader who knows the intent, so scans skip it.
const analyzed = (seeded: FixtureExpectations['vulnerabilities'][number]): boolean =>
  ANALYZED_KINDS.has(seeded.kind) && seeded.analysis !== 'review';
/** A sandboxed scan starts a container. */
const SCAN_TIMEOUT_MS = 120_000;

let advisoriesDir: string;
beforeAll(async () => {
  advisoriesDir = await mkdtemp(path.join(tmpdir(), 'kawal-fixture-advisories-'));
  await writeFixtureSnapshot(advisoriesDir);
});
afterAll(async () => {
  await rm(advisoriesDir, { recursive: true, force: true });
});

const scans = new Map<string, Promise<ScanResult>>();
/** `kawal scan` on a fixture with the fixture advisory snapshot, once per fixture. */
function scan(dir: string): Promise<ScanResult> {
  const cached = scans.get(dir);
  if (cached !== undefined) {
    return cached;
  }
  const result = (async () => {
    let stdout = '';
    let stderr = '';
    const code = await runCli(
      [
        'scan',
        path.join(FIXTURES, dir),
        ...(SANDBOXED ? [] : ['--no-sandbox']),
        '--advisories-dir',
        advisoriesDir,
      ],
      {
        stdout: { write: (text: string) => (stdout += text) },
        stderr: { write: (text: string) => (stderr += text) },
        cwd: FIXTURES,
      },
    );
    const result = JSON.parse(stdout) as ScanResult;
    // The default gate fails exactly when a finding is block (FR-PRIO-02).
    const block = result.findings.some((f) => f.tier === 'block');
    expect([code, stderr.replace(/kawal: gate (?:passed|failed): .*\n$/, '')]).toEqual([
      block ? EXIT.gateFailed : EXIT.ok,
      SANDBOXED
        ? ''
        : 'kawal: secrets not checked: gitleaks runs only in the sandbox image, and this scan used --no-sandbox.\n' +
          'kawal: taint not checked: Opengrep runs only in the sandbox image, and this scan used --no-sandbox.\n',
    ]);
    expect(stderr).toMatch(block ? /kawal: gate failed: / : /kawal: gate passed: /);
    return result;
  })();
  scans.set(dir, result);
  return result;
}

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures');

/** Folders under fixtures/ that contain an expected.json, as POSIX paths from fixtures/. */
function fixtureDirs(relative = ''): string[] {
  const entries = readdirSync(path.join(FIXTURES, relative), { withFileTypes: true });
  const own = entries.some((e) => e.isFile() && e.name === 'expected.json') ? [relative] : [];
  return [
    ...own,
    ...entries
      .filter((e) => e.isDirectory())
      .flatMap((e) => fixtureDirs(relative === '' ? e.name : `${relative}/${e.name}`)),
  ].toSorted();
}

const FIXTURE_DIRS = fixtureDirs();

function load(dir: string): FixtureExpectations {
  const data: unknown = JSON.parse(readFileSync(path.join(FIXTURES, dir, 'expected.json'), 'utf8'));
  const checked = validateFixtureExpectations(data);
  if (!checked.ok) {
    throw new Error(`${dir}/expected.json: ${JSON.stringify(checked.error)}`);
  }
  return checked.value;
}

describe('M0: the seeded fixtures', () => {
  it('include the Express, NestJS, polyglot, and multi-push fixtures', () => {
    expect(FIXTURE_DIRS).toEqual([
      'go/http-interfile',
      'go/http-service',
      'js-ts/express-basic',
      'js-ts/express-interfile',
      'js-ts/express-web',
      'js-ts/logic-bugs',
      'js-ts/nestjs-basic',
      'js-ts/prompt-injection',
      'multi-push/sqli-lifecycle/push-1',
      'multi-push/sqli-lifecycle/push-2',
      'multi-push/sqli-lifecycle/push-3',
      'polyglot/bug-patterns',
      'polyglot/shop',
      'python/flask-interfile',
      'python/flask-web',
    ]);
  });
});

describe.each(FIXTURE_DIRS)('fixture %s', (dir) => {
  const expected = load(dir);

  it('has a valid answer key naming its own folder, with unique IDs', () => {
    expect(expected.fixture).toBe(dir);
    const ids = [...expected.vulnerabilities, ...expected.safe].map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('points every vulnerability and look-alike at existing, non-blank lines', () => {
    const spans: [string, Span][] = [
      ...expected.vulnerabilities.flatMap((v): [string, Span][] => [
        [v.id, v.location],
        ...(v.source === undefined ? [] : [[`${v.id} source`, v.source] as [string, Span]]),
      ]),
      ...expected.safe.map((s): [string, Span] => [s.id, s.location]),
    ];
    for (const [label, span] of spans) {
      const lines = readFileSync(path.join(FIXTURES, dir, span.file), 'utf8').split('\n');
      expect(span.startLine, label).toBeLessThanOrEqual(span.endLine);
      expect(span.endLine, label).toBeLessThanOrEqual(lines.length);
      for (let line = span.startLine; line <= span.endLine; line++) {
        expect(lines[line - 1]?.trim(), `${label} line ${String(line)}`).not.toBe('');
      }
    }
  });

  it(
    'scans with the expected files and adapters',
    async () => {
      const result = await scan(dir);
      expect({
        files: result.files,
        adapters: result.adapters.map(({ id, coverageTier, files }) => ({
          id,
          coverageTier,
          files,
        })),
      }).toEqual(expected.scan);
    },
    SCAN_TIMEOUT_MS,
  );

  it(
    'reports every seeded vulnerability Kawal analyzes so far (recall)',
    async () => {
      const { findings } = await scan(dir);
      for (const seeded of expected.vulnerabilities.filter(analyzed)) {
        // A dependency entry names its advisory, so another CVE on the same line can't stand in.
        if (seeded.kind === 'dep_cve') {
          expect(seeded.advisory, `${seeded.id} must name its advisory`).toBeDefined();
        }
        const found = findings.some(
          (f) =>
            f.kind === seeded.kind &&
            f.location.file === seeded.location.file &&
            f.location.startLine === seeded.location.startLine &&
            (seeded.advisory === undefined || (f.advisories ?? []).includes(seeded.advisory)),
        );
        expect(
          found,
          `${seeded.id} at ${seeded.location.file}:${String(seeded.location.startLine)}`,
        ).toBe(true);
      }
    },
    SCAN_TIMEOUT_MS,
  );

  it(
    'reports nothing on the safe look-alikes (precision)',
    async () => {
      const { findings } = await scan(dir);
      for (const safe of expected.safe) {
        const flagged = findings.filter(
          (f) =>
            f.location.file === safe.location.file &&
            f.location.startLine <= safe.location.endLine &&
            f.location.endLine >= safe.location.startLine,
        );
        expect(
          flagged.map((f) => f.id),
          safe.id,
        ).toEqual([]);
      }
    },
    SCAN_TIMEOUT_MS,
  );
});

describe.skipIf(!SANDBOXED)(
  'FR-REACH-01: code findings are tied to the routes that reach them',
  () => {
    it(
      'follows the NestJS controller into the service where the injection is',
      async () => {
        const { findings } = await scan('js-ts/nestjs-basic');
        const sql = findings.find((f) => f.location.file === 'src/users/users.service.ts');
        expect(sql?.scores).toMatchObject({ reachability: 'reachable', exposure: 'authenticated' });
        const reached = sql?.evidence.find((e) => e.ruleId === 'reachability.route');
        expect(JSON.stringify(reached?.data)).toContain('UsersController.search');
      },
      SCAN_TIMEOUT_MS,
    );
  },
);

describe.skipIf(!SANDBOXED)(
  'FR-REACH-01: Python findings are tied to the Flask routes that reach them',
  () => {
    it(
      'marks the SQL injection in a Flask handler reachable and unauthenticated',
      async () => {
        const { findings } = await scan('polyglot/shop');
        const sql = findings.find(
          (f) =>
            f.kind === 'taint' && f.location.file === 'api/app.py' && f.location.startLine === 25,
        );
        expect(sql?.scores).toMatchObject({
          reachability: 'reachable',
          exposure: 'unauthenticated',
        });
        expect(
          JSON.stringify(sql?.evidence.find((e) => e.ruleId === 'reachability.route')?.data),
        ).toContain('GET /products');
      },
      SCAN_TIMEOUT_MS,
    );
  },
);

describe.skipIf(!SANDBOXED)('FR-REACH-02: a vulnerable dependency function the app calls', () => {
  it(
    'marks the lodash template advisory reachable from POST /tools/greeting, and the others unknown',
    async () => {
      const { findings } = await scan('js-ts/express-basic');
      const lodash = findings.filter(
        (f) => f.kind === 'dep_cve' && f.advisories?.includes('CVE-2021-23337'),
      );
      expect(lodash.map((f) => f.scores.reachability)).toEqual(['reachable']);
      const evidence = JSON.stringify(lodash[0]?.evidence.at(-1)?.data);
      expect(evidence).toContain('lodash.template');
      expect(evidence).toContain('POST /tools/greeting');
      const others = findings.filter(
        (f) => f.kind === 'dep_cve' && !f.advisories?.includes('CVE-2021-23337'),
      );
      expect(others.every((f) => f.scores.reachability === 'unknown')).toBe(true);
    },
    SCAN_TIMEOUT_MS,
  );
});

describe.skipIf(!SANDBOXED)(
  'FR-REACH-02: a Go advisory that lists its vulnerable functions',
  () => {
    it(
      'marks golang.org/x/text reachable: /locale in worker/main.go calls language.Parse',
      async () => {
        const { findings } = await scan('polyglot/shop');
        const text = findings.find(
          (f) => f.kind === 'dep_cve' && f.advisories?.includes('CVE-2021-38561'),
        );
        expect(text?.scores).toMatchObject({
          reachability: 'reachable',
          exposure: 'unauthenticated',
        });
        const evidence = text?.evidence.find((e) => e.ruleId === 'reachability.dependency');
        expect(JSON.stringify(evidence?.data)).toContain('golang.org/x/text/language.Parse');
        expect(JSON.stringify(evidence?.data)).toContain('ALL /locale');
      },
      SCAN_TIMEOUT_MS,
    );
  },
);

describe.skipIf(!SANDBOXED)('FR-COST-03: findings keep their identity across pushes', () => {
  const PUSHES = [1, 2, 3].map((n) => `multi-push/sqli-lifecycle/push-${String(n)}`);
  /** Rule id to fingerprint, for each push's code findings. */
  const fingerprints = async () =>
    Promise.all(
      PUSHES.map(async (dir) => {
        const { findings } = await scan(dir);
        return new Map(
          findings
            .filter((f) => f.kind === 'taint')
            .map((f) => [f.evidence[0].ruleId, f.fingerprint]),
        );
      }),
    );

  it(
    'keeps a finding whose lines moved, adds a new one, and drops a fixed one',
    async () => {
      const [push1, push2, push3] = await fingerprints();
      const sql = 'js-ts.sql-injection.string-built-query';
      const shell = 'js-ts.command-injection.string-built-shell-command';
      // Push 2 adds lines above the SQL injection (line 9 to 14): same finding.
      expect(push2?.get(sql)).toBe(push1?.get(sql));
      // Push 2 adds a command injection: a new finding.
      expect(push1?.has(shell)).toBe(false);
      expect(push2?.get(shell)).toBeDefined();
      // Push 3 fixes the SQL injection and leaves the command injection as it was.
      expect(push3?.has(sql)).toBe(false);
      expect(push3?.get(shell)).toBe(push2?.get(shell));
    },
    SCAN_TIMEOUT_MS,
  );
});
