// Test helper: an offline advisory snapshot for the seeded fixtures, built through the real
// `updateAdvisories` path from small OSV-style records. The IDs, aliases, affected ranges, and CVSS
// vectors are those of the real advisories; summaries are shortened.
import { gzipSync } from 'node:zlib';

import { EPSS_URL, KEV_URL, updateAdvisories } from '../src/advisories.ts';
import type { Download } from '../src/advisories.ts';

/** A minimal stored (uncompressed) ZIP: enough to stand in for OSV's all.zip. */
export function storedZip(entries: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** Adds the `ecosystem_specific.imports` of a Go record. */
const withGoSymbols = (json: string, imports: unknown[]): string => {
  const parsed = JSON.parse(json) as { affected: Record<string, unknown>[] };
  return JSON.stringify({
    ...parsed,
    affected: parsed.affected.map((a) => ({ ...a, ecosystem_specific: { imports } })),
  });
};

const record = (
  id: string,
  aliases: string[],
  ecosystem: string,
  name: string,
  type: 'SEMVER' | 'ECOSYSTEM',
  fixed: string,
  extra: Record<string, unknown> = {},
) =>
  JSON.stringify({
    id,
    aliases,
    summary: `${name} advisory ${id}`,
    affected: [
      {
        package: { ecosystem, name },
        ranges: [{ type, events: [{ introduced: '0' }, { fixed }] }],
      },
    ],
    ...extra,
  });

/** OSV archives, keyed by OSV ecosystem name, for the dependency CVEs seeded in the fixtures. */
export const FIXTURE_ARCHIVES: Readonly<Record<string, Buffer>> = {
  npm: storedZip({
    'GHSA-35jh-r3h4-6jhm.json': record(
      'GHSA-35jh-r3h4-6jhm',
      ['CVE-2021-23337'],
      'npm',
      'lodash',
      'SEMVER',
      '4.17.21',
      {
        severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H' }],
        database_specific: { cwe_ids: ['CWE-77', 'CWE-94'], severity: 'HIGH' },
      },
    ),
    'GHSA-cph5-m8f7-6c5x.json': record(
      'GHSA-cph5-m8f7-6c5x',
      ['CVE-2021-3749'],
      'npm',
      'axios',
      'SEMVER',
      '0.21.2',
      {
        database_specific: { cwe_ids: ['CWE-1333'], severity: 'HIGH' },
      },
    ),
  }),
  PyPI: storedZip({
    'GHSA-6757-jp84-gxfx.json': record(
      'GHSA-6757-jp84-gxfx',
      ['CVE-2020-1747', 'PYSEC-2020-96'],
      'PyPI',
      'PyYAML',
      'ECOSYSTEM',
      '5.3.1',
      {
        database_specific: { cwe_ids: ['CWE-20'], severity: 'CRITICAL' },
      },
    ),
    // The same issue from PyPI's own database: must merge with the GHSA entry into one finding.
    'PYSEC-2020-96.json': record(
      'PYSEC-2020-96',
      ['CVE-2020-1747', 'GHSA-6757-jp84-gxfx'],
      'PyPI',
      'pyyaml',
      'ECOSYSTEM',
      '5.3.1',
    ),
  }),
  Go: storedZip({
    // Go's database lists the vulnerable functions (the real list), which the others don't.
    'GO-2021-0113.json': withGoSymbols(
      record(
        'GO-2021-0113',
        ['CVE-2021-38561', 'GHSA-ppp9-7jff-5vj2'],
        'Go',
        'golang.org/x/text',
        'SEMVER',
        '0.3.7',
      ),
      [
        {
          path: 'golang.org/x/text/language',
          symbols: ['MatchStrings', 'MustParse', 'Parse', 'ParseAcceptLanguage'],
        },
      ],
    ),
  }),
};

/**
 * Exploit signals for the fixture CVEs. Real KEV status (none of these is in KEV); the EPSS scores
 * are made up but kept below 0.01, so they add nothing to the fixtures' risk. Tests that need a KEV
 * entry use their own download.
 */
export const FIXTURE_KEV = Buffer.from(
  JSON.stringify({ dateReleased: '2026-10-16T17:02:15.000Z', vulnerabilities: [] }),
);
export const FIXTURE_EPSS = gzipSync(
  [
    '#model_version:v2025.03.14,score_date:2026-10-17T00:00:00Z',
    'cve,epss,percentile',
    'CVE-2021-23337,0.00512,0.66000',
    '',
  ].join('\n'),
);

export const fixtureDownload: Download = (url) => {
  if (url === KEV_URL || url === EPSS_URL) {
    return Promise.resolve({
      bytes: url === KEV_URL ? FIXTURE_KEV : FIXTURE_EPSS,
      lastModified: '2026-10-17T00:00:00.000Z',
    });
  }
  const ecosystem = decodeURIComponent(/\/([^/]+)\/all\.zip$/.exec(url)?.[1] ?? '');
  const bytes = FIXTURE_ARCHIVES[ecosystem];
  return bytes === undefined
    ? Promise.reject(new Error(`no test archive for ${url}`))
    : Promise.resolve({ bytes, lastModified: '2026-10-17T00:00:00.000Z' });
};

/** Writes the fixture snapshot into `dir` (as `kawal advisories update` would) and makes it current. */
export async function writeFixtureSnapshot(dir: string): Promise<void> {
  await updateAdvisories(dir, ['go', 'npm', 'pypi'], fixtureDownload, () => undefined);
}
