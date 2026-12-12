import { gzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { hashCanonical, isKawalError, sha256Hex } from '@kawal/core';
import type { JsonValue } from '@kawal/core';

import { makeZip } from '../test/make-zip.ts';
import { isAffected } from './match.ts';
import { buildSnapshot, loadSnapshot } from './snapshot.ts';

const LODASH = {
  id: 'GHSA-35jh-r3h4-6jhm',
  aliases: ['CVE-2021-23337'],
  summary: 'Command Injection in lodash',
  published: '2021-05-06T16:05:51Z',
  modified: '2024-03-15T00:00:00Z',
  database_specific: { cwe_ids: ['CWE-94', 'CWE-77'], severity: 'HIGH' },
  severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H' }],
  affected: [
    {
      package: { ecosystem: 'npm', name: 'lodash' },
      ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }],
    },
    // A different ecosystem in the same record is ignored for npm.
    { package: { ecosystem: 'PyPI', name: 'lodash' }, versions: ['1.0'] },
  ],
};
const WITHDRAWN = { ...LODASH, id: 'GHSA-withdrawn', withdrawn: '2022-01-01T00:00:00Z' };
const OTHER = {
  id: 'GHSA-aaaa-bbbb-cccc',
  aliases: [],
  summary: 'Old issue',
  affected: [
    {
      package: { ecosystem: 'npm', name: 'lodash' },
      ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.12' }] }],
    },
  ],
};

const archive = makeZip({
  'GHSA-35jh-r3h4-6jhm.json': JSON.stringify(LODASH),
  'GHSA-withdrawn.json': JSON.stringify(WITHDRAWN),
  'GHSA-aaaa-bbbb-cccc.json': JSON.stringify(OTHER),
  'broken.json': '{not json',
});
const source = {
  ecosystem: 'npm',
  osvEcosystem: 'npm',
  archive,
  sourceDate: '2026-10-17T03:03:08Z',
};

describe('FR-SCA-03: advisory snapshots', () => {
  it('keeps the needed fields per package, sorted, without withdrawn or malformed records', () => {
    const { manifest, files } = buildSnapshot([source]);
    expect(manifest.ecosystems).toMatchObject([
      { ecosystem: 'npm', osvEcosystem: 'npm', packages: 1, advisories: 2, file: 'npm.jsonl' },
    ]);
    const line = JSON.parse(files.get('npm.jsonl')?.trim() ?? '') as {
      name: string;
      advisories: { id: string; cwes: string[]; severity: unknown }[];
    };
    expect(line.name).toBe('lodash');
    expect(line.advisories.map((a) => a.id)).toEqual([
      'GHSA-35jh-r3h4-6jhm',
      'GHSA-aaaa-bbbb-cccc',
    ]);
    expect(line.advisories[0]?.cwes).toEqual(['CWE-77', 'CWE-94']);
    expect(line.advisories[0]?.severity).toEqual({
      cvss: { version: '3.1', vector: 'CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H' },
      level: 'high',
    });
  });

  it('is deterministic: the same archive gives the same bytes and snapshot ID', () => {
    const shuffled = makeZip({
      'GHSA-aaaa-bbbb-cccc.json': JSON.stringify(OTHER),
      'GHSA-35jh-r3h4-6jhm.json': JSON.stringify(LODASH),
    });
    const a = buildSnapshot([source]);
    const b = buildSnapshot([{ ...source, archive: shuffled }]);
    expect(b.files.get('npm.jsonl')).toBe(a.files.get('npm.jsonl'));
    expect(buildSnapshot([source]).manifest.id).toBe(a.manifest.id);
    expect(a.manifest.id).toMatch(/^[0-9a-f]{64}$/);
  });

  it('finds the advisories affecting an installed version', () => {
    const { manifest, files } = buildSnapshot([source]);
    const index = loadSnapshot(manifest, (file) => files.get(file) ?? '');
    const hits = (version: string) =>
      index
        .lookup('npm', 'lodash')
        .filter((a) => isAffected(a, version, undefined))
        .map((a) => a.id);
    expect(hits('4.17.11')).toEqual(['GHSA-35jh-r3h4-6jhm', 'GHSA-aaaa-bbbb-cccc']);
    expect(hits('4.17.15')).toEqual(['GHSA-35jh-r3h4-6jhm']);
    expect(hits('4.17.21')).toEqual([]);
    expect(index.lookup('npm', 'left-pad')).toEqual([]);
    expect(index.snapshotId).toBe(manifest.id);
  });

  it('applies the adapter name rule on both sides', () => {
    const { manifest, files } = buildSnapshot([source]);
    const lower = (_ecosystem: string, name: string) => name.toLowerCase();
    expect(
      loadSnapshot(manifest, (f) => files.get(f) ?? '', lower).lookup('npm', 'LoDash'),
    ).toHaveLength(2);
  });

  it('NFR-04: lazily, reads the data only on the first lookup, with the same answers', () => {
    const { manifest, files } = buildSnapshot([source]);
    const read: string[] = [];
    const index = loadSnapshot(
      manifest,
      (file) => {
        read.push(file);
        return files.get(file) ?? '';
      },
      undefined,
      { lazy: true },
    );
    expect(index.snapshotId).toBe(manifest.id);
    expect(read).toEqual([]);
    const eager = loadSnapshot(manifest, (file) => files.get(file) ?? '');
    expect(index.lookup('npm', 'lodash')).toEqual(eager.lookup('npm', 'lodash'));
    expect(read.length).toBeGreaterThan(0);
    const after = read.length;
    index.lookup('npm', 'lodash');
    expect(read.length).toBe(after);
    // A tampered data file still fails, at the first lookup.
    const bad = loadSnapshot(manifest, () => 'tampered', undefined, { lazy: true });
    expect(() => bad.lookup('npm', 'lodash')).toThrow();
  });

  it('refuses a data file that does not match the manifest', () => {
    const { manifest } = buildSnapshot([source]);
    expect(() => loadSnapshot(manifest, () => 'tampered\n')).toThrow(
      expect.toSatisfy((error: unknown) => isKawalError(error, 'SNAPSHOT_INVALID')) as Error,
    );
  });
});

/** A manifest and files whose hashes and ID are consistent, so only the checked flaw remains. */
function consistent(fileContent: string, extra: Partial<Record<string, unknown>> = {}) {
  const ecosystems = [
    {
      ecosystem: 'npm',
      osvEcosystem: 'npm',
      sourceDate: '',
      archiveSha256: sha256Hex('archive'),
      file: 'npm.jsonl',
      fileSha256: sha256Hex(fileContent),
      packages: 1,
      advisories: 1,
      ...extra,
    },
  ];
  return {
    manifest: {
      format: 1,
      id: hashCanonical({ format: 1, ecosystems }),
      ecosystems,
    },
    read: () => fileContent,
  };
}

const invalidSnapshot = expect.toSatisfy((error: unknown) =>
  isKawalError(error, 'SNAPSHOT_INVALID'),
) as Error;

describe('FR-SCA-03: snapshots read from disk are not trusted', () => {
  it('refuses a manifest format other than 1', () => {
    const { manifest, files } = buildSnapshot([source]);
    expect(() => loadSnapshot({ ...manifest, format: 2 }, (f) => files.get(f) ?? '')).toThrow(
      invalidSnapshot,
    );
  });

  it("refuses a manifest that doesn't hash to its ID", () => {
    const { manifest, files } = buildSnapshot([source]);
    const edited = {
      ...manifest,
      ecosystems: manifest.ecosystems.map((e) => ({ ...e, sourceDate: 'edited' })),
    };
    expect(() => loadSnapshot(edited, (f) => files.get(f) ?? '')).toThrow(invalidSnapshot);
  });

  it('refuses a manifest naming a file outside the snapshot folder, before reading it', () => {
    const { manifest, read } = consistent('', { file: '../../secrets.jsonl' });
    let reads = 0;
    expect(() =>
      loadSnapshot(manifest, () => {
        reads++;
        return read();
      }),
    ).toThrow(invalidSnapshot);
    expect(reads).toBe(0);
  });

  it('refuses a line that breaks the schema, even when every hash matches', () => {
    const line = JSON.stringify({ name: 'lodash', advisories: [{ id: 'X', injected: true }] });
    const { manifest, read } = consistent(`${line}\n`);
    expect(() => loadSnapshot(manifest, read)).toThrow(invalidSnapshot);
  });

  it('refuses a line that is not JSON, even when every hash matches', () => {
    const { manifest, read } = consistent('{not json\n');
    expect(() => loadSnapshot(manifest, read)).toThrow(invalidSnapshot);
  });

  it('refuses a manifest listing one ecosystem twice', () => {
    const { manifest, files } = buildSnapshot([source]);
    const doubled = [...manifest.ecosystems, ...manifest.ecosystems];
    const forged = {
      format: 1,
      id: hashCanonical({ format: 1, ecosystems: doubled } as unknown as JsonValue),
      ecosystems: doubled,
    };
    expect(() => loadSnapshot(forged, (f) => files.get(f) ?? '')).toThrow(invalidSnapshot);
  });

  it('refuses to build with the same ecosystem twice', () => {
    expect(() => buildSnapshot([source, { ...source, sourceDate: 'later' }])).toThrow(
      invalidSnapshot,
    );
  });

  it('builds only lines that pass its own schema, dropping empty strings from OSV', () => {
    const odd = {
      id: 'GHSA-odd',
      aliases: ['', 'CVE-2099-0001'],
      affected: [
        {
          package: { ecosystem: 'npm', name: 'odd' },
          versions: ['', '1.0.0'],
          ranges: [
            { type: 'SEMVER', events: [{ introduced: '' }] },
            { type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '' }, { fixed: '2.0.0' }] },
          ],
        },
      ],
    };
    const { manifest, files } = buildSnapshot([
      { ...source, archive: makeZip({ 'GHSA-odd.json': JSON.stringify(odd) }) },
    ]);
    const [advisory] = loadSnapshot(manifest, (f) => files.get(f) ?? '').lookup('npm', 'odd');
    expect(advisory?.aliases).toEqual(['CVE-2099-0001']);
    expect(advisory?.versions).toEqual(['1.0.0']);
    expect(advisory?.ranges).toEqual([
      { type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '2.0.0' }] },
    ]);
  });
});

describe('FR-REACH-02: the functions an advisory lists', () => {
  const goRecord = (imports: unknown) => ({
    id: 'GO-2099-0001',
    aliases: ['CVE-2099-0002'],
    affected: [
      {
        package: { ecosystem: 'Go', name: 'example.com/lib' },
        ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.2.0' }] }],
        ecosystem_specific: { imports },
      },
    ],
  });
  const lookup = (record: unknown) => {
    const { manifest, files } = buildSnapshot([
      {
        ecosystem: 'go',
        osvEcosystem: 'Go',
        archive: makeZip({ 'GO-2099-0001.json': JSON.stringify(record) }),
        sourceDate: 'then',
      },
    ]);
    return loadSnapshot(manifest, (f) => files.get(f) ?? '').lookup('go', 'example.com/lib')[0];
  };

  it('keeps the packages and symbols of Go imports, sorted, and drops imports without symbols', () => {
    expect(
      lookup(
        goRecord([
          { path: 'example.com/lib/b', symbols: ['Parse', 'Decode'] },
          { path: 'example.com/lib/a', symbols: ['Server.Handle'] },
          { path: 'example.com/lib/c' },
          { path: 'example.com/lib/d', symbols: [] },
          { symbols: ['Nowhere'] },
        ]),
      )?.symbols,
    ).toEqual([
      { path: 'example.com/lib/a', names: ['Server.Handle'] },
      { path: 'example.com/lib/b', names: ['Decode', 'Parse'] },
    ]);
  });

  it('has no symbols field when the source lists none', () => {
    expect(lookup(goRecord([{ path: 'example.com/lib' }]))).not.toHaveProperty('symbols');
    expect(lookup(goRecord('nonsense'))).not.toHaveProperty('symbols');
  });
});

/** A KEV catalog and an EPSS file in the shapes CISA and FIRST publish. */
const KEV = Buffer.from(
  JSON.stringify({
    catalogVersion: '2026.10.16',
    dateReleased: '2026-10-16T17:02:15.000Z',
    vulnerabilities: [
      { cveID: 'CVE-2021-44228', vendorProject: 'Apache' },
      { cveID: 'not-a-cve' },
      { cveID: 'CVE-2020-1747' },
    ],
  }),
);
const epssFile = (rows: string) =>
  gzipSync(
    `#model_version:v2025.03.14,score_date:2026-10-17T12:55:00Z\ncve,epss,percentile\n${rows}`,
  );
const EPSS = epssFile(
  'CVE-2021-44228,0.94358,0.99960\nCVE-2021-23337,0.01237,0.78000\nCVE-2020-1,2.5,1\n' +
    'CVE-2020-0001,0x1,1\nCVE-2020-0002, ,1\nCVE-2020-0003,-0,1\nbroken\n',
);
const isInvalid = expect.toSatisfy((error: unknown) =>
  isKawalError(error, 'SNAPSHOT_INVALID'),
) as Error;

describe('FR-PRIO-04: KEV and EPSS in the advisory snapshot', () => {
  it('stores one sorted line per CVE, with each source date and hash in the manifest', () => {
    const { manifest, files } = buildSnapshot([source], { kev: KEV, epss: EPSS });
    expect(files.get('exploits.jsonl')).toBe(
      [
        '{"cve":"CVE-2020-1747","kev":true}',
        '{"cve":"CVE-2021-23337","epss":0.01237}',
        '{"cve":"CVE-2021-44228","kev":true,"epss":0.94358}',
        '',
      ].join('\n'),
    );
    expect(manifest.exploits).toEqual({
      kevDate: '2026-10-16T17:02:15.000Z',
      kevSha256: sha256Hex(KEV),
      epssDate: '2026-10-17T12:55:00.000Z',
      epssSha256: sha256Hex(EPSS),
      file: 'exploits.jsonl',
      fileSha256: sha256Hex(files.get('exploits.jsonl') ?? ''),
      kev: 2,
      epss: 2,
    });
    // The ID covers the exploit data, and is unchanged for a snapshot without it.
    expect(manifest.id).not.toBe(buildSnapshot([source]).manifest.id);
    expect(buildSnapshot([source], { kev: KEV, epss: EPSS }).manifest.id).toBe(manifest.id);
  });

  it('gives each CVE its signals, kev: false for unlisted ones, and nothing without the data', () => {
    const built = buildSnapshot([source], { kev: KEV, epss: EPSS });
    const index = loadSnapshot(built.manifest, (file) => built.files.get(file) ?? '');
    expect(index.exploits('CVE-2021-44228')).toEqual({ kev: true, epss: 0.94358 });
    expect(index.exploits('CVE-2021-23337')).toEqual({ kev: false, epss: 0.01237 });
    expect(index.exploits('CVE-1999-0001')).toEqual({ kev: false });
    const old = buildSnapshot([source]);
    expect(
      loadSnapshot(old.manifest, (file) => old.files.get(file) ?? '').exploits('CVE-2021-44228'),
    ).toBeUndefined();
  });

  it.each([
    ['a KEV catalog that is not JSON', Buffer.from('<html>'), EPSS],
    ['a KEV catalog without a list', Buffer.from('{}'), EPSS],
    ['an EPSS file that is not gzip', KEV, Buffer.from('cve,epss,percentile\n')],
    ['an EPSS file without its header', KEV, gzipSync('id,score\nCVE-2021-44228,0.9\n')],
  ])('refuses %s', (_label, kev, epss) => {
    expect(() => buildSnapshot([source], { kev, epss })).toThrow(isInvalid);
  });

  /** Loads a snapshot whose exploit file holds `content`, with consistent hashes and ID. */
  const withExploitFile = (content: string, file = 'exploits.jsonl') => {
    const built = buildSnapshot([source], { kev: KEV, epss: EPSS });
    const exploits = { ...built.manifest.exploits, file, fileSha256: sha256Hex(content) };
    const manifest = {
      ...built.manifest,
      exploits,
      id: hashCanonical({
        format: 1,
        ecosystems: built.manifest.ecosystems,
        exploits,
      } as unknown as JsonValue),
    };
    const files = new Map([...built.files, [file, content]]);
    return () => loadSnapshot(manifest, (name) => files.get(name) ?? '');
  };

  it('refuses a tampered exploit file', () => {
    const built = buildSnapshot([source], { kev: KEV, epss: EPSS });
    const read = (file: string) =>
      file === 'exploits.jsonl' ? 'tampered\n' : (built.files.get(file) ?? '');
    expect(() => loadSnapshot(built.manifest, read)).toThrow(isInvalid);
  });

  it.each([
    ['a line that breaks the schema', '{"cve":"CVE-2021-1234","epss":7}\n', 'exploits.jsonl'],
    [
      'a CVE listed twice',
      '{"cve":"CVE-2021-44228","kev":true}\n{"cve":"CVE-2021-44228","epss":0.5}\n',
      'exploits.jsonl',
    ],
    ['a line that is not JSON', '{\n', 'exploits.jsonl'],
    ['an exploit file named like an ecosystem file', '{"cve":"CVE-2021-44228"}\n', 'npm.jsonl'],
  ])('refuses %s', (_label, content, file) => {
    expect(withExploitFile(content, file)).toThrow(isInvalid);
  });
});
