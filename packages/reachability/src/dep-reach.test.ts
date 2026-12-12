import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { CallGraph } from '@kawal/adapter-sdk';
import { computeFingerprint, scoreRisk, validateFinding } from '@kawal/core';
import type { Finding, PackageAdvisory } from '@kawal/core';

import { applyDependencyReach } from './dep-reach.ts';
import { parseVulnSymbols } from './vuln-symbols.ts';
import type { VulnSymbolEntry } from './vuln-symbols.ts';

const SYMBOLS: VulnSymbolEntry[] = [
  { package: 'lodash', advisories: ['CVE-2021-23337'], modules: ['lodash'], symbols: ['template'] },
  { package: 'PyYAML', advisories: ['CVE-2017-18342'], modules: ['yaml'], symbols: ['load'] },
];

const fn = (id: string, name: string) => ({
  id,
  name,
  file: `${id}.ts`,
  startLine: 3,
  endLine: 9,
});

const GRAPH: CallGraph = {
  functions: [fn('h', 'handler'), fn('s', 'service'), fn('lonely', 'lonely')],
  calls: [{ from: 'h', to: 's' }],
  entries: [{ function: 'h', method: 'POST', path: '/greet', guards: [], public: false }],
  externals: [
    { from: 's', module: 'lodash', symbol: 'template' },
    { from: 's', module: 'lodash', symbol: 'map' },
    { from: 'lonely', module: 'yaml', symbol: 'load' },
  ],
};

const dep = (name: string, advisories: string[], exploit = 0): Finding => {
  const { risk, tier, terms } = scoreRisk({
    base: 7.5,
    exploitPoints: exploit,
    reachability: 'unknown',
  });
  return {
    id: 'dep-0000000000000000',
    fingerprint: computeFingerprint({
      kind: 'dep_cve',
      ecosystem: 'npm',
      packageName: name,
      advisoryId: advisories[0] ?? '',
      manifest: 'package.json',
    }),
    kind: 'dep_cve',
    ecosystem: 'npm',
    coverageTier: 3,
    title: `${name} 1.0.0: x`,
    advisories,
    location: { file: 'package.json', startLine: 5, endLine: 5 },
    evidence: [
      { analyzer: 'sca', ruleId: advisories[0], data: { package: name, version: '1.0.0' } },
    ],
    scores: {
      reachability: 'unknown',
      exposure: 'unknown',
      risk,
      inputs: { ...terms, severitySource: 'cvss' },
    },
    decisions: [],
    tier,
    status: 'baseline',
    introducedBy: 'base',
  } as Finding;
};

const apply = (findings: Finding[], symbols = SYMBOLS) =>
  applyDependencyReach({ findings, graphs: [GRAPH], symbols, analyzer: 'reachability@0.0.0' });

describe('FR-REACH-02: a vulnerable function the application calls', () => {
  it('is reachable when a route handler reaches the call, with the call and the chain', () => {
    const [out] = apply([dep('lodash', ['CVE-2021-23337', 'GHSA-35jh-r3h4-6jhm'])]);
    expect(out?.scores).toMatchObject({ reachability: 'reachable', exposure: 'unauthenticated' });
    expect(validateFinding(out).ok).toBe(true);
    const data = out?.evidence.at(-1)?.data as {
      calls: { symbol: string; in: string }[];
      routes: { route: string; chain: string[] }[];
    };
    expect(out?.evidence.at(-1)?.ruleId).toBe('reachability.dependency');
    expect(data.calls).toEqual([
      { symbol: 'lodash.template', in: 'service', file: 's.ts', line: 3 },
    ]);
    expect(data.routes).toEqual([
      { route: 'POST /greet', guards: [], chain: ['handler', 'service'] },
    ]);
  });

  it('keeps the exploit points when it re-scores', () => {
    const [out] = apply([dep('lodash', ['CVE-2021-23337'], 25)]);
    // 75 base + 25 exploit + 0 reach + 15 open route = 115, capped at 100.
    expect(out?.scores.risk).toBe(100);
    expect(dep('lodash', ['CVE-2021-23337'], 25).scores.risk).toBe(90);
  });

  it('is possibly reachable when the application calls it but no route is known to', () => {
    const [out] = apply([dep('PyYAML', ['CVE-2017-18342'])]);
    expect(out?.scores).toMatchObject({ reachability: 'possibly_reachable', exposure: 'unknown' });
  });

  it('matches package names the way PyPI does, and any advisory ID of the finding', () => {
    expect(apply([dep('pyyaml', ['GHSA-x', 'CVE-2017-18342'])])[0]?.scores.reachability).toBe(
      'possibly_reachable',
    );
    expect(apply([dep('py_yaml', ['CVE-2017-18342'])])[0]?.scores.reachability).toBe('unknown');
  });

  it('never says unreachable: no use found, no entry, or other functions used stay unknown', () => {
    const noUse = dep('lodash', ['CVE-2020-8203']);
    const noEntry = dep('left-pad', ['CVE-2099-1']);
    const otherFunction = dep('lodash', ['CVE-2020-28500']);
    const withEntries: VulnSymbolEntry[] = [
      ...SYMBOLS,
      { package: 'lodash', advisories: ['CVE-2020-28500'], modules: ['lodash'], symbols: ['trim'] },
    ];
    for (const finding of apply([noUse, noEntry, otherFunction], withEntries)) {
      expect(finding.scores.reachability).toBe('unknown');
    }
  });

  it('only touches dependency findings, and does nothing without data', () => {
    const code = { ...dep('lodash', ['CVE-2021-23337']), kind: 'taint' } as Finding;
    expect(apply([code])[0]).toEqual(code);
    const finding = dep('lodash', ['CVE-2021-23337']);
    expect(apply([finding], [])[0]).toEqual(finding);
  });
});

describe('FR-REACH-02: the vulnerable-symbols files', () => {
  const good =
    'entries:\n  - package: lodash\n    advisories: [CVE-2021-23337]\n    symbols: [template]\n';

  it('reads an entry, defaulting the module to the package', () => {
    expect(parseVulnSymbols(good, 'x.yaml')).toEqual([
      {
        package: 'lodash',
        advisories: ['CVE-2021-23337'],
        modules: ['lodash'],
        symbols: ['template'],
      },
    ]);
  });

  it.each([
    ['not yaml: [', 'not valid YAML'],
    ['other: 1', 'needs an "entries" list'],
    ['entries:\n  - package: ""\n    advisories: [CVE-2021-1]\n    symbols: [a]', '"package"'],
    ['entries:\n  - package: p\n    advisories: []\n    symbols: [a]', '"advisories"'],
    ['entries:\n  - package: p\n    advisories: [not an id]\n    symbols: [a]', '"advisories"'],
    [
      'entries:\n  - package: p\n    advisories: [CVE-2021-1234]\n    symbols: ["a b"]',
      '"symbols"',
    ],
    [
      'entries:\n  - package: p\n    advisories: [CVE-2021-1234]\n    symbols: [a]\n    typo: 1',
      'unknown field "typo"',
    ],
  ])('rejects %j', (text, problem) => {
    expect(() => parseVulnSymbols(text, 'x.yaml')).toThrow(problem);
  });
});

describe('FR-REACH-02: the catalogs Kawal ships', () => {
  it.each(['js-ts', 'python'])('%s/vuln-symbols.yaml is valid and has entries', (folder) => {
    const file = path.resolve(import.meta.dirname, '../../../rules', folder, 'vuln-symbols.yaml');
    expect(parseVulnSymbols(readFileSync(file, 'utf8'), file).length).toBeGreaterThan(0);
  });
});

describe('FR-REACH-02: the package must match, not only the function name', () => {
  it('ignores a function of the same name from another package', () => {
    const other: CallGraph = {
      ...GRAPH,
      externals: [{ from: 's', module: 'underscore', symbol: 'template' }],
    };
    const [out] = applyDependencyReach({
      findings: [dep('lodash', ['CVE-2021-23337'])],
      graphs: [other],
      symbols: SYMBOLS,
      analyzer: 'reachability@0.0.0',
    });
    expect(out?.scores.reachability).toBe('unknown');
  });
});

describe('FR-REACH-02: functions the advisory snapshot lists (Go)', () => {
  const goGraph: CallGraph = {
    functions: [fn('h', 'handler'), fn('s', 'service')],
    calls: [{ from: 'h', to: 's' }],
    entries: [{ function: 'h', method: 'GET', path: '/x', guards: [], public: false }],
    externals: [
      { from: 's', module: 'example.com/lib/parse', symbol: 'Decode' },
      { from: 's', module: 'example.com/lib/parse', symbol: 'Other' },
    ],
  };
  const advisory = (names: string[], path = 'example.com/lib/parse'): PackageAdvisory => ({
    id: 'GO-2099-0001',
    aliases: ['CVE-2099-0002'],
    summary: '',
    published: '',
    modified: '',
    cwes: [],
    severity: {},
    ranges: [],
    versions: [],
    symbols: [{ path, names: [names[0] ?? '', ...names.slice(1)] }],
  });
  const goFinding = (): Finding => {
    const finding = dep('example.com/lib', ['GO-2099-0001', 'CVE-2099-0002']);
    return {
      ...finding,
      ecosystem: 'go',
      evidence: [
        {
          analyzer: 'sca',
          ruleId: 'GO-2099-0001',
          data: { package: 'example.com/lib', version: '1.0.0', ecosystem: 'go' },
        },
      ],
    };
  };
  const applyGo = (found: PackageAdvisory[]) =>
    applyDependencyReach({
      findings: [goFinding()],
      graphs: [goGraph],
      symbols: [],
      advisories: (ecosystem, name) =>
        ecosystem === 'go' && name === 'example.com/lib' ? found : [],
      analyzer: 'reachability@0.0.0',
    })[0];

  it('is reachable when a route handler reaches a call of a listed function', () => {
    const out = applyGo([advisory(['Decode'])]);
    expect(out?.scores).toMatchObject({ reachability: 'reachable', exposure: 'unauthenticated' });
    expect(out?.evidence[1]?.data).toMatchObject({
      calls: [{ symbol: 'example.com/lib/parse.Decode', in: 'service' }],
    });
  });

  it('stays unknown for a function that is not listed, a package that is not, or no symbols', () => {
    expect(applyGo([advisory(['Encode'])])?.scores.reachability).toBe('unknown');
    expect(applyGo([advisory(['Decode'], 'example.com/lib/other')])?.scores.reachability).toBe(
      'unknown',
    );
    expect(applyGo([{ ...advisory(['Decode']), symbols: [] }])?.scores.reachability).toBe(
      'unknown',
    );
  });

  it('ignores the advisories of the package that the finding is not about', () => {
    const other = { ...advisory(['Decode']), id: 'GO-2099-0009', aliases: ['CVE-2099-0009'] };
    expect(applyGo([other])?.scores.reachability).toBe('unknown');
  });
});
