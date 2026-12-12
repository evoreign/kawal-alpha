import { describe, expect, it } from 'vitest';

import type { ResolvedDependency } from '@kawal/adapter-sdk';
import type { AdvisoryIndex, ExploitSignals, PackageAdvisory } from '@kawal/advisories';
import {
  computeFingerprint,
  computeLegacyDependencyFingerprint,
  validateFinding,
} from '@kawal/core';

import { findDependencyVulnerabilities } from './match.ts';

const advisory = (
  partial: Partial<PackageAdvisory> & Pick<PackageAdvisory, 'id'>,
): PackageAdvisory => ({
  aliases: [],
  summary: '',
  published: '',
  modified: '',
  cwes: [],
  severity: {},
  ranges: [],
  versions: [],
  ...partial,
});

const LODASH = advisory({
  id: 'GHSA-35jh-r3h4-6jhm',
  aliases: ['CVE-2021-23337'],
  summary: 'Command Injection in lodash',
  cwes: ['CWE-77', 'CWE-94'],
  severity: {
    cvss: { version: '3.1', vector: 'CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H' },
    level: 'high',
  },
  ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }],
});
const PYYAML_GHSA = advisory({
  id: 'GHSA-6757-jp84-gxfx',
  aliases: ['CVE-2020-1747', 'PYSEC-2020-96'],
  summary: 'Improper Input Validation in PyYAML',
  severity: { level: 'critical' },
  ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '5.3.1' }] }],
});
const PYYAML_PYSEC = advisory({
  id: 'PYSEC-2020-96',
  aliases: ['CVE-2020-1747', 'GHSA-6757-jp84-gxfx'],
  ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '5.3.1' }] }],
});

const SNAPSHOT = 'a'.repeat(64);
const index = (
  records: Record<string, PackageAdvisory[]>,
  exploits?: Record<string, ExploitSignals>,
): AdvisoryIndex => ({
  snapshotId: SNAPSHOT,
  lookup: (ecosystem, name) => records[`${ecosystem}:${name.toLowerCase()}`] ?? [],
  exploits: (cve) => (exploits === undefined ? undefined : (exploits[cve] ?? { kev: false })),
});

const dep = (partial: Partial<ResolvedDependency>): ResolvedDependency => ({
  ecosystem: 'npm',
  name: 'lodash',
  version: '4.17.15',
  direct: true,
  location: { file: 'package.json', startLine: 10, endLine: 10 },
  ...partial,
});

const naiveOrder = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) {
    const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (d !== 0) {
      return Math.sign(d);
    }
  }
  return 0;
};

const run = (
  dependencies: ResolvedDependency[],
  records: Record<string, PackageAdvisory[]>,
  exploits?: Record<string, ExploitSignals>,
) =>
  findDependencyVulnerabilities({
    adapterId: 'js-ts',
    coverageTier: 3,
    dependencies,
    index: index(records, exploits),
    versionOrder: (ecosystem) => (ecosystem === 'pypi' ? naiveOrder : undefined),
    analyzer: 'sca@0.0.0',
  });

describe('FR-SCA-02: vulnerable dependencies become scored findings', () => {
  it('reports lodash 4.17.15 with CVSS, risk, fix version, and a stable fingerprint', () => {
    const [finding, ...rest] = run([dep({})], { 'npm:lodash': [LODASH] });
    expect(rest).toEqual([]);
    expect(validateFinding(finding).ok).toBe(true);
    expect(finding).toMatchObject({
      kind: 'dep_cve',
      language: 'js-ts',
      ecosystem: 'npm',
      coverageTier: 3,
      title: 'lodash 4.17.15: Command Injection in lodash',
      cwe: ['CWE-77', 'CWE-94'],
      advisories: ['CVE-2021-23337', 'GHSA-35jh-r3h4-6jhm'],
      location: { file: 'package.json', startLine: 10, endLine: 10 },
      scores: {
        cvss: { version: '3.1', base: 7.2 },
        reachability: 'unknown',
        risk: 62,
        inputs: { base: 72, reach: -10, severitySource: 'cvss:GHSA-35jh-r3h4-6jhm' },
      },
      tier: 'warn',
      status: 'baseline',
      introducedBy: 'base',
    });
    expect(finding?.fingerprint).toBe(
      computeFingerprint({
        kind: 'dep_cve',
        ecosystem: 'npm',
        packageName: 'lodash',
        advisoryId: 'CVE-2021-23337',
        manifest: 'package.json',
      }),
    );
    expect(finding?.evidence[0]).toEqual({
      analyzer: 'sca@0.0.0',
      ruleId: 'CVE-2021-23337',
      data: {
        package: 'lodash',
        version: '4.17.15',
        ecosystem: 'npm',
        direct: true,
        fixedIn: ['4.17.21'],
        advisorySnapshot: SNAPSHOT,
        legacyFingerprint: computeLegacyDependencyFingerprint({
          ecosystem: 'npm',
          packageName: 'lodash',
          advisoryId: 'CVE-2021-23337',
        }),
      },
    });
  });

  it('records how a dependency is pulled in, and scores a development-only one as not exposed', () => {
    const prod = run([dep({ scope: 'prod', via: ['express', 'lodash'], direct: false })], {
      'npm:lodash': [LODASH],
    })[0];
    const dev = run([dep({ scope: 'dev', via: ['webpack', 'lodash'], direct: false })], {
      'npm:lodash': [LODASH],
    })[0];
    expect(dev?.evidence[0]?.data).toMatchObject({ scope: 'dev', via: ['webpack', 'lodash'] });
    expect(prod?.scores.exposure).toBe('unknown');
    expect(dev?.scores.exposure).toBe('internal');
    expect(dev?.scores.risk).toBe((prod?.scores.risk ?? 0) - 20);
  });

  it('reports nothing for a fixed version', () => {
    expect(run([dep({ version: '4.17.21' })], { 'npm:lodash': [LODASH] })).toEqual([]);
  });

  it('merges advisories that are aliases of each other into one finding', () => {
    const findings = run(
      [
        dep({
          ecosystem: 'pypi',
          name: 'PyYAML',
          version: '5.3',
          location: { file: 'requirements.txt', startLine: 2, endLine: 2 },
        }),
      ],
      { 'pypi:pyyaml': [PYYAML_PYSEC, PYYAML_GHSA] },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.advisories).toEqual([
      'CVE-2020-1747',
      'GHSA-6757-jp84-gxfx',
      'PYSEC-2020-96',
    ]);
    expect(findings[0]?.scores).toMatchObject({
      risk: 85,
      inputs: { severitySource: 'level:critical' },
    });
    expect(findings[0]?.tier).toBe('block');
  });

  it('I1: the same package in two lockfiles is two findings, each with the old fingerprint in its evidence', () => {
    const findings = run(
      [
        dep({
          direct: false,
          location: { file: 'app/pnpm-lock.yaml', startLine: 40, endLine: 40 },
        }),
        dep({
          direct: false,
          location: { file: 'tests/pnpm-lock.yaml', startLine: 9, endLine: 9 },
        }),
      ],
      { 'npm:lodash': [LODASH] },
    );
    expect(findings.map((f) => f.location.file).toSorted()).toEqual([
      'app/pnpm-lock.yaml',
      'tests/pnpm-lock.yaml',
    ]);
    expect(new Set(findings.map((f) => f.fingerprint)).size).toBe(2);
    const legacy = findings.map(
      (f) => (f.evidence[0].data as { legacyFingerprint?: string }).legacyFingerprint,
    );
    // Version 1 had no file: both findings share it.
    expect(new Set(legacy).size).toBe(1);
    expect(legacy[0]).toBe(
      computeLegacyDependencyFingerprint({
        ecosystem: 'npm',
        packageName: 'lodash',
        advisoryId: 'CVE-2021-23337',
      }),
    );
    expect(legacy[0]).not.toBe(findings[0]?.fingerprint);
  });

  it('I1: the same entry twice in one lockfile stays one finding', () => {
    const entry = dep({
      direct: false,
      location: { file: 'package-lock.json', startLine: 40, endLine: 40 },
    });
    const findings = run([entry, { ...entry, version: '4.17.11' }], { 'npm:lodash': [LODASH] });
    expect(findings).toHaveLength(1);
  });

  it('falls back to a middle severity when an advisory has no rating', () => {
    const [finding] = run([dep({})], {
      'npm:lodash': [advisory({ id: 'GHSA-x', ranges: LODASH.ranges })],
    });
    expect(finding?.scores).toMatchObject({ risk: 40, inputs: { severitySource: 'default' } });
    expect(finding?.tier).toBe('info');
  });

  it('reports the same findings whatever order equal entries come in', () => {
    const records = { 'npm:lodash': [LODASH] };
    // Two direct declarations (a monorepo) and one transitive entry for the same package: one
    // finding for each file that declares it (I1).
    const entries = [
      dep({ location: { file: 'web/package.json', startLine: 7, endLine: 7 } }),
      dep({ location: { file: 'api/package.json', startLine: 12, endLine: 12 } }),
      dep({ direct: false, location: { file: 'package-lock.json', startLine: 3, endLine: 3 } }),
    ];
    const outputs = [entries, entries.toReversed(), [entries[1], entries[2], entries[0]]].map(
      (order) =>
        JSON.stringify(
          run(
            order.filter((e) => e !== undefined),
            records,
          ),
        ),
    );
    expect(new Set(outputs).size).toBe(1);
    expect(
      run(entries, records)
        .map((f) => f.location.file)
        .toSorted(),
    ).toEqual(['api/package.json', 'package-lock.json', 'web/package.json']);
  });

  it('is deterministic and sorted by fingerprint', () => {
    const records = {
      'npm:lodash': [LODASH],
      'npm:other': [advisory({ id: 'GHSA-o', ranges: LODASH.ranges })],
    };
    const deps = [dep({ name: 'other' }), dep({})];
    const first = run(deps, records);
    expect(JSON.stringify(run(deps.toReversed(), records))).toBe(JSON.stringify(first));
    expect(first.map((f) => f.fingerprint)).toEqual(first.map((f) => f.fingerprint).toSorted());
  });
});

describe('FR-PRIO-04: KEV and EPSS raise the risk of a dependency finding', () => {
  const scoresOf = (exploits?: Record<string, ExploitSignals>) =>
    run([dep({})], { 'npm:lodash': [LODASH] }, exploits)[0]?.scores;

  it('adds 25 for a CVE in KEV, which makes the finding block', () => {
    const finding = run(
      [dep({})],
      { 'npm:lodash': [LODASH] },
      {
        'CVE-2021-23337': { kev: true, epss: 0.5 },
      },
    )[0];
    expect(validateFinding(finding).ok).toBe(true);
    expect(finding?.scores).toMatchObject({ kev: true, epss: 0.5, risk: 87 });
    expect(finding?.scores.inputs).toMatchObject({ exploit: 25 });
    expect(finding?.tier).toBe('block');
  });

  it.each([
    [0.2, 15, 77],
    [0.05, 5, 67],
    [0.001, 0, 62],
  ])('EPSS %d adds %d (risk %d)', (epss, exploit, risk) => {
    const scores = scoresOf({ 'CVE-2021-23337': { kev: false, epss } });
    expect(scores).toMatchObject({ kev: false, epss, risk, inputs: { exploit } });
  });

  it('records kev: false for a CVE the data does not list', () => {
    const scores = scoresOf({});
    expect(scores).toMatchObject({ kev: false, risk: 62 });
    expect(scores).not.toHaveProperty('epss');
  });

  it('claims nothing when the snapshot has no exploit data', () => {
    const scores = scoresOf();
    expect(scores).not.toHaveProperty('kev');
    expect(scores).not.toHaveProperty('epss');
  });
});
