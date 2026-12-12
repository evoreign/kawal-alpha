import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  validateAdapterMessage,
  validateAdapterResult,
  validateAdvisorySnapshotLine,
  validateAdvisorySnapshotManifest,
  validateExploitLine,
  validateConfig,
  validateFinding,
  validateFixtureExpectations,
  validateGitleaksReport,
  validateOpengrepReport,
  validateScanResult,
} from './schema-validation.ts';

const EXAMPLES = path.resolve(import.meta.dirname, '../../../schemas/examples');

function examples(schema: string): { name: string; data: unknown }[] {
  const dir = path.join(EXAMPLES, schema);
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => ({
      name: file,
      data: JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as unknown,
    }));
}

const validators = {
  'adapter-protocol': validateAdapterMessage,
  'advisory-snapshot': validateAdvisorySnapshotManifest,
  config: validateConfig,
  finding: validateFinding,
  'scan-result': validateScanResult,
  'fixture-expectations': validateFixtureExpectations,
  'gitleaks-report': validateGitleaksReport,
  'opengrep-report': validateOpengrepReport,
};

describe.each(Object.entries(validators))('%s schema examples', (schema, validate) => {
  const all = examples(schema);

  it('has at least one valid and one invalid example', () => {
    expect(all.some((e) => e.name.startsWith('valid-'))).toBe(true);
    expect(all.some((e) => e.name.startsWith('invalid-'))).toBe(true);
  });

  it.each(all.filter((e) => e.name.startsWith('valid-')))('accepts $name', ({ data }) => {
    expect(validate(data)).toEqual({ ok: true, value: data });
  });

  it.each(all.filter((e) => e.name.startsWith('invalid-')))('rejects $name', ({ data }) => {
    const result = validate(data);
    expect(result.ok).toBe(false);
  });
});

describe('FR-CFG-01: invalid config fails fast with the path to the error', () => {
  it('names the offending key and its location', () => {
    const result = validateConfig({ version: 1, analyzers: { sca: true, unknown_analyzer: true } });
    expect(result).toEqual({
      ok: false,
      error: [
        { path: '/analyzers', message: 'must NOT have additional properties: "unknown_analyzer"' },
      ],
    });
  });

  it('reports every problem, sorted by path', () => {
    const result = validateConfig({ version: 2, budgets: { max_files_per_pr: 0 } });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.map((issue) => issue.path)).toEqual([
      '/budgets/max_files_per_pr',
      '/version',
    ]);
  });
});

describe('FR-DEC-10: the model version is pinned, never "latest"', () => {
  it('rejects latest and accepts an exact version', () => {
    const latest = validateConfig({ version: 1, decisions: { model: 'latest' } });
    expect(!latest.ok && latest.error[0]?.path).toBe('/decisions/model');
    expect(validateConfig({ version: 1, decisions: { model: 'jev-1.13.0' } }).ok).toBe(true);
  });
});

describe('FR-LANG-02: adapter results are checked against the method that was called', () => {
  const detection = { files: ['src/a.ts'], ecosystems: ['npm'] };

  it('accepts a result that matches its method', () => {
    expect(validateAdapterResult('detect', detection)).toEqual({ ok: true, value: detection });
    expect(validateAdapterResult('shutdown', null).ok).toBe(true);
  });

  it('rejects a valid result for another method', () => {
    expect(validateAdapterResult('normalizeSlice', detection).ok).toBe(false);
    expect(validateAdapterResult('initialize', detection).ok).toBe(false);
  });

  it('rejects paths that escape the repository or have more than one spelling', () => {
    for (const file of ['../etc/passwd', '/abs.ts', 'C:/a.ts', 'a\\b.ts', './a.ts', 'a//b.ts']) {
      const result = validateAdapterResult('detect', { files: [file], ecosystems: [] });
      expect(result.ok, file).toBe(false);
    }
  });
});

describe('FR-SCA-03: advisory snapshot lines are validated before use', () => {
  const line = {
    name: 'lodash',
    advisories: [
      {
        id: 'GHSA-35jh-r3h4-6jhm',
        aliases: ['CVE-2021-23337'],
        summary: 'Command Injection in lodash',
        published: '',
        modified: '',
        cwes: ['CWE-94'],
        severity: { level: 'high' },
        ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }],
        versions: [],
      },
    ],
  };

  it('accepts a well-formed line', () => {
    expect(validateAdvisorySnapshotLine(line)).toEqual({ ok: true, value: line });
  });

  it.each([
    ['an event with two bounds', { introduced: '0', fixed: '1.0.0' }],
    ['an unknown event', { limit: '2.0.0' }],
    ['an empty bound', { fixed: '' }],
  ])('rejects %s', (_label, event) => {
    const bad = {
      ...line,
      advisories: [{ ...line.advisories[0], ranges: [{ type: 'SEMVER', events: [event] }] }],
    };
    expect(validateAdvisorySnapshotLine(bad).ok).toBe(false);
  });

  it('rejects an injected field and a missing name', () => {
    expect(validateAdvisorySnapshotLine({ ...line, extra: true }).ok).toBe(false);
    expect(validateAdvisorySnapshotLine({ advisories: [] }).ok).toBe(false);
  });
});

describe('NFR-01: validation output is deterministic', () => {
  it('returns identical issues across runs', () => {
    const input = { version: 3, paths: { include: [1] }, extra: true };
    expect(JSON.stringify(validateConfig(input))).toBe(JSON.stringify(validateConfig(input)));
  });
});

describe('FR-PRIO-04: exploit lines are validated before use', () => {
  it.each([
    [{ cve: 'CVE-2021-44228', kev: true, epss: 0.94 }],
    [{ cve: 'CVE-2021-23337', epss: 0.01 }],
  ])('accepts %j', (line) => {
    expect(validateExploitLine(line)).toEqual({ ok: true, value: line });
  });

  it.each([
    ['a non-CVE ID', { cve: 'GHSA-35jh-r3h4-6jhm', epss: 0.1 }],
    ['kev: false', { cve: 'CVE-2021-44228', kev: false }],
    ['an EPSS score over 1', { cve: 'CVE-2021-44228', epss: 1.5 }],
    ['an injected field', { cve: 'CVE-2021-44228', extra: 1 }],
  ])('rejects %s', (_label, line) => {
    expect(validateExploitLine(line).ok).toBe(false);
  });
});
