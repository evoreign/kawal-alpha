// The gate (FR-PRIO-02): `kawal scan` fails with its own exit code when a finding is `block`
// after the policy in .kawal.yml, and a broken policy is a config error. In-process scans
// (`--no-sandbox`) with the fixture advisory snapshot, where lodash 4.17.15 is vulnerable.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { EXIT, runCli } from '../src/cli.ts';
import { writeFixtureSnapshot } from './osv-snapshot.ts';

let advisoriesDir: string;
beforeAll(async () => {
  advisoriesDir = await mkdtemp(path.join(tmpdir(), 'kawal-gate-advisories-'));
  await writeFixtureSnapshot(advisoriesDir);
});
afterAll(async () => {
  await rm(advisoriesDir, { recursive: true, force: true });
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kawal-gate-'));
  await writeFile(
    path.join(root, 'package.json'),
    '{ "name": "demo", "dependencies": { "lodash": "4.17.15" } }\n',
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function scan(config?: string, ...extra: string[]) {
  if (config !== undefined) {
    await writeFile(path.join(root, '.kawal.yml'), config);
  }
  let stdout = '';
  let stderr = '';
  const code = await runCli(['scan', '--no-sandbox', '--advisories-dir', advisoriesDir, ...extra], {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    cwd: root,
  });
  return { code, stdout, stderr };
}

describe('FR-PRIO-02: the gate turns findings into a pass or a fail', () => {
  it('passes under the default policy when nothing is block', async () => {
    const { code, stdout, stderr } = await scan();
    const result = JSON.parse(stdout) as { findings: { kind: string; tier: string }[] };
    expect(result.findings.map((f) => [f.kind, f.tier])).toEqual([['dep_cve', 'warn']]);
    expect(code).toBe(EXIT.ok);
    expect(stderr).toContain('kawal: gate passed: 0 block, 1 warn, 0 info.\n');
  });

  it('fails with exit code 4 when a policy rule makes a finding block', async () => {
    const { code, stdout, stderr } = await scan(
      'version: 1\ngate:\n  block:\n    - "sca.risk >= 50"\n',
    );
    const result = JSON.parse(stdout) as { findings: { tier: string }[] };
    expect(result.findings.map((f) => f.tier)).toEqual(['block']);
    expect(code).toBe(EXIT.gateFailed);
    expect(stderr).toContain('kawal: gate failed: 1 block, 0 warn, 0 info.\n');
  });
});

describe('D3: a full scan (no --base) fails on any block finding', () => {
  it('D3: fails on a block finding even though nothing says it is new', async () => {
    const { code } = await scan('version: 1\ngate:\n  block:\n    - "sca.risk >= 50"\n');
    expect(code).toBe(EXIT.gateFailed);
  });
});

describe('FR-CFG-01: a broken gate policy fails fast', () => {
  it('reports the expression and where it is, without scanning', async () => {
    const { code, stdout, stderr } = await scan(
      'version: 1\ngate:\n  block:\n    - "sca.rsik >= 50"\n',
    );
    expect(code).toBe(EXIT.config);
    expect(stdout).toBe('');
    expect(stderr).toMatch(/\/gate\/block\/0: unknown name "sca\.rsik"/);
  });
});

describe('FR-PRIO-04: gate rules see KEV and EPSS from the advisory snapshot', () => {
  it('records the signals on the finding and lets rules use them', async () => {
    const { stdout } = await scan();
    const [finding] = (JSON.parse(stdout) as { findings: { scores: object }[] }).findings;
    // The fixture snapshot lists lodash's CVE with a low EPSS score and not in KEV.
    expect(finding?.scores).toMatchObject({ kev: false, epss: 0.00512 });

    const byEpss = await scan('version: 1\ngate:\n  block:\n    - "sca.epss >= 0.005"\n');
    expect(byEpss.code).toBe(EXIT.gateFailed);
    const byKev = await scan('version: 1\ngate:\n  block:\n    - "sca.kev"\n');
    expect(byKev.code).toBe(EXIT.ok);
  });
});

describe('FR-PR-10: findings marked as false positives never block', () => {
  it('keeps an ignored finding in the result as ignored and info, and passes the gate', async () => {
    const policy = 'version: 1\ngate:\n  block:\n    - "sca.risk >= 50"\n';
    const first = await scan(policy);
    expect(first.code).toBe(EXIT.gateFailed);
    const [finding] = (JSON.parse(first.stdout) as { findings: { fingerprint: string }[] })
      .findings;
    await writeFile(path.join(root, 'ignored.json'), JSON.stringify([finding?.fingerprint]));

    const { code, stdout } = await scan(policy, '--ignored', 'ignored.json');
    expect(code).toBe(EXIT.ok);
    expect(
      (JSON.parse(stdout) as { findings: { status: string; tier: string }[] }).findings,
    ).toMatchObject([{ status: 'ignored', tier: 'info' }]);
  });

  it('refuses an ignore file that is not a list of fingerprints', async () => {
    await writeFile(path.join(root, 'ignored.json'), '["lodash"]');
    const { code, stderr } = await scan(undefined, '--ignored', 'ignored.json');
    expect(code).toBe(EXIT.internalError);
    expect(stderr).toContain('IGNORED_INVALID');
  });
});
