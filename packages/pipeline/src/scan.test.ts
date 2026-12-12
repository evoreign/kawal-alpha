import { describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from '@kawal/adapter-sdk';
import type { LanguageAdapter } from '@kawal/adapter-sdk';
import type { AdvisoryIndex } from '@kawal/advisories';
import {
  computeFingerprint,
  computeRenameKey,
  DEFAULT_CONFIG,
  hashConfig,
  isKawalError,
  KawalError,
  validateScanResult,
  whitespaceNormalizer,
} from '@kawal/core';
import type { Finding } from '@kawal/core';

import { runScan } from './scan.ts';
import type { ScanAnalyzer } from './scan.ts';

const byExtension = (
  id: string,
  extension: string,
  ecosystems: string[] = [],
): LanguageAdapter => ({
  id,
  version: '1.0.0',
  protocolVersion: PROTOCOL_VERSION,
  coverage: () => ({ providers: ['normalizer'] }),
  detect: ({ files }) =>
    Promise.resolve({ files: files.filter((f) => f.endsWith(extension)).toSorted(), ecosystems }),
  normalizeSlice: () => Promise.resolve(''),
});

const FILES = ['src/a.ts', 'src/b.ts', 'test/a.test.ts', 'main.py', 'README.md'];
const ADAPTERS = [byExtension('py', '.py', ['pypi']), byExtension('js-ts', '.ts', ['npm'])];

describe('M0: a scan produces a schema-valid result', () => {
  it('records files in scope, adapters with tiers, and the config hash', async () => {
    const result = await runScan({
      files: FILES,
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: ADAPTERS,
      kawalVersion: '0.0.0',
    });
    expect(validateScanResult(result).ok).toBe(true);
    expect(result).toEqual({
      schemaVersion: 1,
      kawalVersion: '0.0.0',
      config: { source: null, hash: hashConfig(DEFAULT_CONFIG) },
      advisorySnapshotId: null,
      files: 5,
      adapters: [
        {
          id: 'js-ts',
          version: '1.0.0',
          protocolVersion: '1.0',
          coverageTier: 3,
          files: 3,
          ecosystems: ['npm'],
        },
        {
          id: 'py',
          version: '1.0.0',
          protocolVersion: '1.0',
          coverageTier: 3,
          files: 1,
          ecosystems: ['pypi'],
        },
      ],
      analyzers: [
        { id: 'dependencies', tool: 'osv', status: 'skipped', reason: 'no advisory snapshot' },
      ],
      facts: {
        repoMap: {
          scope: 'all_files',
          modules: [
            { path: '.', files: 2, functions: 0, routes: 0, unguardedRoutes: 0 },
            { path: 'src', files: 2, functions: 0, routes: 0, unguardedRoutes: 0 },
            { path: 'test', files: 1, functions: 0, routes: 0, unguardedRoutes: 0 },
          ],
          hubs: [],
          sinks: [],
          dependencies: [],
        },
      },
      findings: [],
    });
  });

  it('applies paths.include and paths.exclude before adapters see the files', async () => {
    const result = await runScan({
      files: FILES,
      config: { version: 1, paths: { exclude: ['test/**', '**/*.py'] } },
      configSource: '.kawal.yml',
      adapters: ADAPTERS,
      kawalVersion: '0.0.0',
    });
    expect(result.files).toBe(3);
    expect(result.adapters.map((a) => [a.id, a.files])).toEqual([['js-ts', 2]]);
    expect(result.config.source).toBe('.kawal.yml');
  });

  it('FR-SEC-01: no code check or adapter sees a minified bundle, whatever paths says', async () => {
    let adapterSaw: readonly string[] = [];
    const spy: LanguageAdapter = {
      ...byExtension('js-ts', '.js', ['npm']),
      detect: ({ files }) => {
        adapterSaw = files;
        return Promise.resolve({ files: [...files], ecosystems: ['npm'] });
      },
    };
    const result = await runScan({
      files: [...FILES, 'public/app.min.js', 'public/lib.min.mjs'],
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: [spy],
      kawalVersion: '0.0.0',
    });
    expect(result.files).toBe(FILES.length);
    expect(adapterSaw).toEqual(FILES.toSorted());
    expect(result.notAnalyzed?.counts).toEqual({ generated: 2 });
  });
});

describe('NFR-01: scans are deterministic', () => {
  it('returns identical bytes regardless of file order', async () => {
    const scan = (files: string[]) =>
      runScan({
        files,
        config: DEFAULT_CONFIG,
        configSource: null,
        adapters: ADAPTERS,
        kawalVersion: '0.0.0',
      });
    expect(JSON.stringify(await scan(FILES.toReversed()))).toBe(JSON.stringify(await scan(FILES)));
  });
});

describe('FR-SCA-02: the scan reports vulnerable dependencies', () => {
  const lodash = {
    id: 'GHSA-35jh-r3h4-6jhm',
    aliases: ['CVE-2021-23337'],
    summary: 'Command Injection in lodash',
    published: '',
    modified: '',
    cwes: ['CWE-94'],
    severity: { level: 'high' as const },
    ranges: [
      {
        type: 'SEMVER' as const,
        events: [{ introduced: '0' }, { fixed: '4.17.21' }] as [
          { introduced: string },
          { fixed: string },
        ],
      },
    ],
    versions: [],
  };
  const index: AdvisoryIndex = {
    snapshotId: 'b'.repeat(64),
    lookup: (ecosystem, name) => (ecosystem === 'npm' && name === 'lodash' ? [lodash] : []),
    exploits: () => undefined,
  };
  const withDependencies = (
    location: { file: string; startLine: number; endLine: number },
    read = 'package.json',
  ): LanguageAdapter => ({
    ...byExtension('js-ts', '.json', ['npm']),
    coverage: () => ({ providers: ['normalizer', 'dependencies'] }),
    dependencies: {
      resolve: async (repo) => {
        await repo.readText(read);
        return [{ ecosystem: 'npm', name: 'lodash', version: '4.17.15', direct: true, location }];
      },
    },
  });
  const scan = (adapter: LanguageAdapter) =>
    runScan({
      files: ['package.json', 'secrets.env'],
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: [adapter],
      kawalVersion: '0.0.0',
      readText: () => Promise.resolve('{}'),
      advisories: index,
    });

  it('matches resolved dependencies and records the snapshot', async () => {
    const result = await scan(
      withDependencies({ file: 'package.json', startLine: 10, endLine: 10 }),
    );
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.advisorySnapshotId).toBe('b'.repeat(64));
    expect(
      result.findings.map((f) => [f.kind, f.advisories, f.location.file, f.location.startLine]),
    ).toEqual([['dep_cve', ['CVE-2021-23337', 'GHSA-35jh-r3h4-6jhm'], 'package.json', 10]]);
    expect(result.analyzers).toEqual([{ id: 'dependencies', tool: 'osv', status: 'ran' }]);
  });

  it('drops dependencies pointing outside the files the adapter owns', async () => {
    const result = await scan(withDependencies({ file: 'secrets.env', startLine: 1, endLine: 1 }));
    expect(result.findings).toEqual([]);
  });

  it('lets an adapter read only the files it owns', async () => {
    await expect(
      scan(withDependencies({ file: 'package.json', startLine: 1, endLine: 1 }, 'secrets.env')),
    ).rejects.toThrow(
      expect.toSatisfy((error: unknown) => isKawalError(error, 'SCAN_FILE_DENIED')) as Error,
    );
  });

  it('drops a dependency whose end line is not a whole line number', async () => {
    const result = await scan(
      withDependencies({ file: 'package.json', startLine: 1, endLine: 1.5 }),
    );
    expect(result.findings).toEqual([]);
  });

  it('skips matching, and records no snapshot, without a way to read manifests', async () => {
    const result = await runScan({
      files: ['package.json'],
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: [withDependencies({ file: 'package.json', startLine: 10, endLine: 10 })],
      kawalVersion: '0.0.0',
      advisories: index,
    });
    expect(result.findings).toEqual([]);
    expect(result.advisorySnapshotId).toBeNull();
    expect(result.analyzers).toEqual([
      { id: 'dependencies', tool: 'osv', status: 'skipped', reason: 'files could not be read' },
    ]);
  });

  it('records the snapshot when matching ran, even if no adapter resolves dependencies', async () => {
    const result = await runScan({
      files: ['package.json'],
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: [byExtension('js-ts', '.json', ['npm'])],
      kawalVersion: '0.0.0',
      readText: () => Promise.resolve('{}'),
      advisories: index,
    });
    expect(result.findings).toEqual([]);
    expect(result.advisorySnapshotId).toBe('b'.repeat(64));
  });
});

describe('NFR-08: language-neutral analyzers are recorded, and one that fails does not stop the scan', () => {
  const finding = (file: string): Finding => {
    const fingerprint = computeFingerprint({
      kind: 'secret',
      secretType: 'test',
      file,
      secretValueHash: 'c'.repeat(64),
    });
    return {
      id: `secret-${fingerprint.slice(0, 16)}`,
      fingerprint,
      kind: 'secret',
      coverageTier: 3,
      title: 'Hard-coded secret (test)',
      cwe: ['CWE-798'],
      location: { file, startLine: 1, endLine: 1 },
      evidence: [{ analyzer: 'test@1.0.0', ruleId: 'test', data: {} }],
      scores: { exposure: 'unknown', risk: 75, inputs: {} },
      decisions: [],
      tier: 'warn',
      status: 'baseline',
      introducedBy: 'base',
    };
  };
  const scanWith = (analyzers: readonly ScanAnalyzer[]) =>
    runScan({
      files: ['src/a.ts', 'test/a.test.ts'],
      config: { version: 1, paths: { exclude: ['test/**'] } },
      configSource: null,
      adapters: [],
      kawalVersion: '0.0.0',
      analyzers,
    });

  it('runs an analyzer on the files in scope and keeps only its findings there', async () => {
    let seen: readonly string[] = [];
    const result = await scanWith([
      {
        id: 'secrets',
        tool: 'gitleaks',
        run: ({ files }) => {
          seen = files;
          return Promise.resolve({
            version: '8.30.1',
            findings: [finding('src/a.ts'), finding('test/a.test.ts')],
          });
        },
      },
    ]);
    expect(seen).toEqual(['src/a.ts']);
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.findings.map((f) => f.location.file)).toEqual(['src/a.ts']);
    expect(result.analyzers).toEqual([
      { id: 'dependencies', tool: 'osv', status: 'skipped', reason: 'no advisory snapshot' },
      { id: 'secrets', tool: 'gitleaks', version: '8.30.1', status: 'ran' },
    ]);
  });

  it('records a failing analyzer as failed and keeps the rest of the scan', async () => {
    const result = await scanWith([
      {
        id: 'secrets',
        tool: 'gitleaks',
        run: () =>
          Promise.reject(new KawalError('SECRETS_SCAN_FAILED', 'gitleaks exited with code 2.')),
      },
      { id: 'other', run: () => Promise.resolve({ findings: [finding('src/a.ts')] }) },
    ]);
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.analyzers).toEqual([
      { id: 'dependencies', tool: 'osv', status: 'skipped', reason: 'no advisory snapshot' },
      { id: 'other', status: 'ran' },
      { id: 'secrets', tool: 'gitleaks', status: 'failed', reason: 'gitleaks exited with code 2.' },
    ]);
  });

  it('records an analyzer that cannot run here as skipped, with the reason', async () => {
    const result = await scanWith([
      { id: 'secrets', tool: 'gitleaks', unavailable: 'gitleaks runs only in the sandbox image' },
    ]);
    expect(result.analyzers?.find((a) => a.id === 'secrets')).toEqual({
      id: 'secrets',
      tool: 'gitleaks',
      status: 'skipped',
      reason: 'gitleaks runs only in the sandbox image',
    });
  });

  it('rejects two analyzers with the same id', async () => {
    await expect(scanWith([{ id: 'dependencies', unavailable: 'twice' }])).rejects.toThrow(
      expect.toSatisfy((error: unknown) => isKawalError(error, 'SCAN_INPUT_INVALID')) as Error,
    );
  });

  it('records the version of the rules an analyzer ran (FR-UX-11)', async () => {
    const result = await scanWith([
      {
        id: 'taint',
        tool: 'opengrep',
        run: () => Promise.resolve({ findings: [], version: '1.30.2', ruleset: 'd'.repeat(64) }),
      },
    ]);
    expect(result.analyzers?.find((a) => a.id === 'taint')).toEqual({
      id: 'taint',
      tool: 'opengrep',
      version: '1.30.2',
      ruleset: 'd'.repeat(64),
      status: 'ran',
    });
  });

  it('fails only that analyzer, keeping none of its findings, when it reports bad versions', async () => {
    const result = await scanWith([
      {
        id: 'taint',
        tool: 'opengrep',
        run: () => Promise.resolve({ findings: [finding('src/a.ts')], ruleset: 'not-a-hash' }),
      },
      { id: 'other', run: () => Promise.resolve({ findings: [], version: '' }) },
      { id: 'fine', run: () => Promise.resolve({ findings: [], version: '1.0.0' }) },
    ]);
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.analyzers).toEqual([
      { id: 'dependencies', tool: 'osv', status: 'skipped', reason: 'no advisory snapshot' },
      { id: 'fine', version: '1.0.0', status: 'ran' },
      { id: 'other', status: 'failed', reason: 'Analyzer "other" reported an empty version.' },
      {
        id: 'taint',
        tool: 'opengrep',
        status: 'failed',
        reason: 'Analyzer "taint" reported a rule-set version that is not a SHA-256.',
      },
    ]);
  });

  it("gives analyzers each file's owner and code normalized by it, for fingerprints", async () => {
    // A recognizable normalizer: upper-cases the lines asked for.
    const shouting: LanguageAdapter = {
      ...byExtension('js-ts', '.ts', ['npm']),
      normalizeSlice: ({ source, range }) =>
        Promise.resolve(
          source
            .split('\n')
            .slice(range.startLine - 1, range.endLine)
            .join('\n')
            .toUpperCase(),
        ),
    };
    const texts: Record<string, string> = {
      'src/a.ts': 'const a = 1;\nconst b = 2;\n',
      'notes.txt': 'one   two\n',
    };
    const reads: string[] = [];
    let seen: unknown[] = [];
    let denied: unknown;
    await runScan({
      files: ['src/a.ts', 'notes.txt', 'test/a.test.ts'],
      config: { version: 1, paths: { exclude: ['test/**'] } },
      configSource: null,
      adapters: [shouting],
      kawalVersion: '0.0.0',
      readText: (path) => {
        reads.push(path);
        return Promise.resolve(texts[path] ?? '');
      },
      analyzers: [
        {
          id: 'probe',
          run: async ({ normalize, ownerOf }) => {
            seen = [
              await normalize('src/a.ts', { startLine: 2, endLine: 2 }),
              await normalize('src/a.ts', { startLine: 1, endLine: 1 }),
              await normalize('notes.txt', { startLine: 1, endLine: 1 }),
              ownerOf('src/a.ts'),
              ownerOf('notes.txt'),
            ];
            denied = await normalize('test/a.test.ts', { startLine: 1, endLine: 1 }).catch(
              (error: unknown) => error,
            );
            return { findings: [] };
          },
        },
      ],
    });
    expect(seen).toEqual([
      'CONST B = 2;',
      'CONST A = 1;',
      whitespaceNormalizer.normalizeSlice({
        path: 'notes.txt',
        source: texts['notes.txt'] ?? '',
        range: { startLine: 1, endLine: 1 },
      }),
      { adapterId: 'js-ts', coverageTier: 3 },
      undefined,
    ]);
    expect(isKawalError(denied, 'SCAN_FILE_DENIED')).toBe(true);
    // Each file is read once, however often it is normalized.
    expect(reads.toSorted()).toEqual(['notes.txt', 'src/a.ts']);
  });
});

describe('FR-AUTH-04: the scan checks routes for a missing guard', () => {
  const route = (path: string, guards: string[], startLine: number) => ({
    framework: 'web',
    method: 'GET',
    path,
    file: 'src/users.ts',
    startLine,
    endLine: startLine,
    group: 'src/users.ts#users',
    guards,
    public: false,
  });
  const withRoutes = (routes: () => Promise<ReturnType<typeof route>[]>): LanguageAdapter => ({
    ...byExtension('js-ts', '.ts'),
    coverage: () => ({ providers: ['normalizer', 'frameworks'] }),
    frameworks: { routes },
  });
  const scan = (adapter: LanguageAdapter, readText?: (path: string) => Promise<string>) =>
    runScan({
      files: ['src/users.ts'],
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: [adapter],
      kawalVersion: '0.0.0',
      ...(readText === undefined ? {} : { readText }),
    });
  const read = () => Promise.resolve('x');
  const ROUTES = [
    route('/a', ['requireAuth'], 1),
    route('/b', ['requireAuth'], 2),
    route('/c', [], 3),
  ];

  it('reports the unguarded route and records the check', async () => {
    const result = await scan(
      withRoutes(() => Promise.resolve(ROUTES)),
      read,
    );
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.findings.map((f) => [f.kind, f.location.startLine, f.tier])).toEqual([
      ['authz', 3, 'warn'],
    ]);
    expect(result.analyzers).toContainEqual({ id: 'authz', status: 'ran' });
  });

  it('records no authz check when no adapter extracts routes', async () => {
    const result = await scan(byExtension('js-ts', '.ts'), read);
    expect((result.analyzers ?? []).map((a) => a.id)).toEqual(['dependencies']);
  });

  it('skips the check when files cannot be read', async () => {
    const result = await scan(withRoutes(() => Promise.resolve(ROUTES)));
    expect(result.analyzers).toContainEqual({
      id: 'authz',
      status: 'skipped',
      reason: 'files could not be read',
    });
    expect(result.findings).toEqual([]);
  });

  it('records a provider that throws as failed and keeps the scan', async () => {
    const result = await scan(
      withRoutes(() => Promise.reject(new Error('boom'))),
      read,
    );
    expect(result.analyzers).toContainEqual({ id: 'authz', status: 'failed', reason: 'boom' });
    expect(result.findings).toEqual([]);
  });
});

describe('FR-REACH-01: the scan scores findings that route handlers can reach', () => {
  const graph = {
    functions: [{ id: 'h', name: 'handler', file: 'src/a.ts', startLine: 1, endLine: 10 }],
    calls: [],
    entries: [{ function: 'h', method: 'GET', path: '/x', guards: [], public: false }],
  };
  const withGraph = (build: () => Promise<typeof graph>): LanguageAdapter => ({
    ...byExtension('js-ts', '.ts'),
    coverage: () => ({ providers: ['normalizer', 'callGraph'] }),
    callGraph: { build },
  });
  const taint = (line: number): Finding => ({
    id: 'taint-0000000000000000',
    fingerprint: computeFingerprint({
      kind: 'taint',
      ruleId: 'r',
      normalizedSource: '',
      normalizedSink: String(line),
      sinkSymbol: 'src/a.ts',
    }),
    kind: 'taint',
    coverageTier: 3,
    title: 't',
    location: { file: 'src/a.ts', startLine: line, endLine: line },
    evidence: [{ analyzer: 'x', ruleId: 'r', data: {} }],
    scores: {
      reachability: 'unknown',
      exposure: 'unknown',
      risk: 78,
      inputs: {
        base: 88,
        reach: -10,
        exposure: 0,
        exploit: 0,
        chain: 0,
        severitySource: 'cwe:CWE-89',
      },
    },
    decisions: [],
    tier: 'warn',
    status: 'baseline',
    introducedBy: 'base',
  });
  const scan = (adapter: LanguageAdapter, readText?: (path: string) => Promise<string>) =>
    runScan({
      files: ['src/a.ts'],
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: [adapter],
      kawalVersion: '0.0.0',
      analyzers: [{ id: 'code', run: () => Promise.resolve({ findings: [taint(5)] }) }],
      ...(readText === undefined ? {} : { readText }),
    });
  const read = () => Promise.resolve('x');

  it('re-scores a reached finding and records the check', async () => {
    const result = await scan(
      withGraph(() => Promise.resolve(graph)),
      read,
    );
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.findings[0]?.scores).toMatchObject({
      reachability: 'reachable',
      exposure: 'unauthenticated',
      risk: 100,
    });
    expect(result.findings[0]?.tier).toBe('block');
    expect(result.analyzers).toContainEqual({ id: 'reachability', status: 'ran' });
  });

  it('records no check when no adapter builds a call graph', async () => {
    const result = await scan(byExtension('js-ts', '.ts'), read);
    expect(result.analyzers?.map((a) => a.id)).not.toContain('reachability');
    expect(result.findings[0]?.scores.reachability).toBe('unknown');
  });

  it('records a provider that throws as failed and keeps the findings as they were', async () => {
    const result = await scan(
      withGraph(() => Promise.reject(new Error('boom'))),
      read,
    );
    expect(result.analyzers).toContainEqual({
      id: 'reachability',
      status: 'failed',
      reason: 'boom',
    });
    expect(result.findings[0]?.scores.reachability).toBe('unknown');
  });
});

describe('FR-REACH-01: the result keeps the call graph', () => {
  it('lists the functions, calls, and route handlers the adapters found', async () => {
    const graph = {
      functions: [
        { id: 'a:1:1', name: 'handler', file: 'src/a.ts', startLine: 1, endLine: 4 },
        { id: 'a:6:1', name: 'helper', file: 'src/a.ts', startLine: 6, endLine: 8 },
      ],
      calls: [{ from: 'a:1:1', to: 'a:6:1' }],
      entries: [{ function: 'a:1:1', method: 'GET', path: '/x', guards: ['g'], public: false }],
    };
    const adapter: LanguageAdapter = {
      ...byExtension('js-ts', '.ts'),
      coverage: () => ({ providers: ['normalizer', 'callGraph'] }),
      callGraph: { build: () => Promise.resolve(graph) },
    };
    const result = await runScan({
      files: ['src/a.ts'],
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: [adapter],
      kawalVersion: '0.0.0',
      readText: () => Promise.resolve('x'),
    });
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.facts?.callGraph).toEqual({ truncated: false, ...graph, externals: [] });
  });

  it('has no graph fact when no adapter builds one', async () => {
    const result = await runScan({
      files: ['src/a.ts'],
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: [byExtension('js-ts', '.ts')],
      kawalVersion: '0.0.0',
    });
    expect(result.facts?.callGraph).toBeUndefined();
    expect(result.facts?.routes).toBeUndefined();
  });
});

describe('I2, I3: ignores and renames follow a finding to its new fingerprint', () => {
  const identity = (file: string) =>
    ({
      kind: 'secret',
      secretType: 'test',
      file,
      secretValueHash: 'c'.repeat(64),
    }) as const;
  const secretAt = (file: string): Finding => {
    const fingerprint = computeFingerprint(identity(file));
    return {
      id: `secret-${fingerprint.slice(0, 16)}`,
      fingerprint,
      kind: 'secret',
      coverageTier: 3,
      title: 'Hard-coded secret (test)',
      cwe: ['CWE-798'],
      location: { file, startLine: 1, endLine: 1 },
      evidence: [
        {
          analyzer: 'test@1.0.0',
          ruleId: 'test',
          data: { renameKey: computeRenameKey(identity(file)) },
        },
      ],
      scores: { exposure: 'unknown', risk: 75, inputs: {} },
      decisions: [],
      tier: 'warn',
      status: 'baseline',
      introducedBy: 'base',
    };
  };
  const scan = (findings: Finding[], extra: Partial<Parameters<typeof runScan>[0]>) =>
    runScan({
      files: ['src/new.ts'],
      config: { version: 1 },
      configSource: null,
      adapters: [],
      kawalVersion: '0.0.0',
      analyzers: [{ id: 'secrets', run: () => Promise.resolve({ findings }) }],
      ...extra,
    });

  it('I3: a finding in a renamed file is baseline, and says where it came from', async () => {
    const before = secretAt('src/old.ts');
    const after = secretAt('src/new.ts');
    expect(after.fingerprint).not.toBe(before.fingerprint);
    const result = await scan([after], {
      delta: {
        mergeBase: 'a'.repeat(40),
        baseline: [before.fingerprint],
        moves: [
          {
            from: 'src/old.ts',
            to: 'src/new.ts',
            renameKey: computeRenameKey(identity('src/old.ts')) ?? '',
            fingerprint: before.fingerprint,
          },
        ],
      },
    });
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.findings[0]).toMatchObject({ status: 'baseline', introducedBy: 'base' });
    expect(result.findings[0]?.evidence[0]?.data).toMatchObject({
      renamedFrom: { file: 'src/old.ts', fingerprint: before.fingerprint },
    });
  });

  it('I3: without the rename, the same finding in the new file is new', async () => {
    const result = await scan([secretAt('src/new.ts')], {
      delta: { mergeBase: 'a'.repeat(40), baseline: [secretAt('src/old.ts').fingerprint] },
    });
    expect(result.findings[0]).toMatchObject({ status: 'new', introducedBy: 'pr' });
  });

  it('I3: an ignore of the old path still applies to the renamed file', async () => {
    const before = secretAt('src/old.ts');
    const result = await scan([secretAt('src/new.ts')], {
      delta: {
        mergeBase: 'a'.repeat(40),
        baseline: [before.fingerprint],
        moves: [
          {
            from: 'src/old.ts',
            to: 'src/new.ts',
            renameKey: computeRenameKey(identity('src/old.ts')) ?? '',
            fingerprint: before.fingerprint,
          },
        ],
      },
      ignored: [before.fingerprint],
    });
    expect(result.findings[0]).toMatchObject({ status: 'ignored', tier: 'info' });
  });

  it('I2: an ignore of a finding\u2019s version-1 fingerprint applies to its version-2 fingerprint', async () => {
    const finding = secretAt('src/new.ts');
    const legacy = 'd'.repeat(64);
    const withLegacy: Finding = {
      ...finding,
      evidence: [
        {
          ...finding.evidence[0],
          data: { ...finding.evidence[0].data, legacyFingerprint: legacy },
        },
      ],
    };
    const result = await scan([withLegacy], { ignored: [legacy] });
    expect(result.findings[0]).toMatchObject({ status: 'ignored', tier: 'info' });
  });

  it('I2: an explicit un-ignore (`!fingerprint`) wins over an ignore of the version-1 fingerprint', async () => {
    const finding = secretAt('src/new.ts');
    const legacy = 'd'.repeat(64);
    const withLegacy: Finding = {
      ...finding,
      evidence: [
        {
          ...finding.evidence[0],
          data: { ...finding.evidence[0].data, legacyFingerprint: legacy },
        },
      ],
    };
    const other = secretAt('src/other.ts');
    const otherWithLegacy: Finding = {
      ...other,
      evidence: [
        { ...other.evidence[0], data: { ...other.evidence[0].data, legacyFingerprint: legacy } },
      ],
    };
    const result = await scan([withLegacy, otherWithLegacy], {
      files: ['src/new.ts', 'src/other.ts'],
      ignored: [legacy, `!${finding.fingerprint}`],
    });
    const byFile = new Map(result.findings.map((f) => [f.location.file, f]));
    expect(byFile.get('src/new.ts')?.status).not.toBe('ignored');
    expect(byFile.get('src/other.ts')).toMatchObject({ status: 'ignored', tier: 'info' });
  });

  it('a direct ignore still applies when the same fingerprint is also marked un-ignored', async () => {
    const finding = secretAt('src/new.ts');
    const result = await scan([finding], {
      ignored: [finding.fingerprint, `!${finding.fingerprint}`],
    });
    expect(result.findings[0]).toMatchObject({ status: 'ignored', tier: 'info' });
  });
});

describe('FR-SEC-01: analyzers that read every file also read the files the code checks leave out', () => {
  const finding = (file: string): Finding => {
    const fingerprint = computeFingerprint({
      kind: 'secret',
      secretType: 'test',
      file,
      secretValueHash: 'd'.repeat(64),
    });
    return {
      id: `secret-${fingerprint.slice(0, 16)}`,
      fingerprint,
      kind: 'secret',
      coverageTier: 3,
      title: 'Hard-coded secret (test)',
      cwe: ['CWE-798'],
      location: { file, startLine: 1, endLine: 1 },
      evidence: [{ analyzer: 'test@1.0.0', ruleId: 'test', data: {} }],
      scores: { exposure: 'unknown', risk: 75, inputs: {} },
      decisions: [],
      tier: 'warn',
      status: 'baseline',
      introducedBy: 'base',
    };
  };
  const BUNDLE = 'public/app.min.js';
  const VENDORED = 'node_modules/x/index.js';
  const seen: Record<string, readonly string[]> = {};
  const reporting = (id: string, everyFile: boolean): ScanAnalyzer => ({
    id,
    everyFile,
    run: ({ files }) => {
      seen[id] = files;
      return Promise.resolve({
        findings: [BUNDLE, VENDORED, 'src/a.ts'].map((file) => finding(file)),
      });
    },
  });
  const scan = (config = DEFAULT_CONFIG, files = ['src/a.ts', BUNDLE]) =>
    runScan({
      files,
      vendoredFiles: [VENDORED],
      config,
      configSource: null,
      adapters: [],
      kawalVersion: '0.0.0',
      analyzers: [reporting('wide', true), reporting('narrow', false)],
    });

  it('gives them the bundle, never a vendored file, and everyone else neither', async () => {
    const result = await scan();
    expect(seen.wide).toEqual(['public/app.min.js', 'src/a.ts']);
    expect(seen.narrow).toEqual(['src/a.ts']);
    // A finding in the bundle is kept; one in a vendored file is dropped like any out-of-scope one.
    expect(result.findings.map((f) => f.location.file).toSorted()).toEqual(
      ['src/a.ts', BUNDLE].toSorted(),
    );
    expect(result.notAnalyzed?.counts).toEqual({ generated: 1, vendored: 1 });
    expect(result.files).toBe(1);
  });

  it('keeps a narrow analyzer to the normal files, as before', async () => {
    const result = await runScan({
      files: ['src/a.ts', BUNDLE],
      vendoredFiles: [VENDORED],
      config: DEFAULT_CONFIG,
      configSource: null,
      adapters: [],
      kawalVersion: '0.0.0',
      analyzers: [reporting('narrow', false)],
    });
    expect(result.findings.map((f) => f.location.file)).toEqual(['src/a.ts']);
  });

  it('paths.exclude still hides them from everyone', async () => {
    const result = await scan({
      version: 1,
      paths: { exclude: ['**/*.min.js', 'node_modules/**'] },
    });
    expect(seen.wide).toEqual(['src/a.ts']);
    expect(result.notAnalyzed).toBeUndefined();
  });
});

describe('FR-UX-03: the result lists the changed files the code checks did not read', () => {
  const scan = (files: string[], vendoredFiles?: string[], paths?: { exclude: string[] }) =>
    runScan({
      files,
      ...(vendoredFiles === undefined ? {} : { vendoredFiles }),
      config: { version: 1, ...(paths === undefined ? {} : { paths }) },
      configSource: null,
      adapters: [],
      kawalVersion: '0.0.0',
    });

  it('is absent when there is nothing to record', async () => {
    const result = await scan(['src/a.ts']);
    expect('notAnalyzed' in result).toBe(false);
  });

  it('lists generated and vendored files sorted, and still validates', async () => {
    const result = await scan(['src/b.min.js', 'src/a.ts', 'a.min.mjs'], ['z/node_modules/q.js']);
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.files).toBe(1);
    expect(result.notAnalyzed).toEqual({
      counts: { generated: 2, vendored: 1 },
      files: [
        { path: 'a.min.mjs', reason: 'generated' },
        { path: 'src/b.min.js', reason: 'generated' },
        { path: 'z/node_modules/q.js', reason: 'vendored' },
      ],
    });
  });

  it('caps the list at 100 but counts all, and counts a path the schema would refuse', async () => {
    const BAD = ['bad', 'name.min.js'].join(String.fromCharCode(92));
    const many = Array.from({ length: 105 }, (_, i) => `m/${String(1000 + i)}.min.js`);
    const result = await scan([...many, BAD]);
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.notAnalyzed?.counts).toEqual({ generated: 106 });
    expect(result.notAnalyzed?.files).toHaveLength(100);
    expect(result.notAnalyzed?.files.map((f) => f.path)).not.toContain(BAD);
  });

  describe('too-large files an analyzer reports as unread', () => {
    const scanUnread = (unread: string[], files = ['src/a.ts', 'src/big.js', 'src/b.js']) =>
      runScan({
        files,
        config: { version: 1 },
        configSource: null,
        adapters: [],
        kawalVersion: '0.0.0',
        analyzers: [{ id: 'reader', run: () => Promise.resolve({ findings: [], unread }) }],
      });

    it('records them as too-large, sorted, and leaves the analyzer ok', async () => {
      const result = await scanUnread(['src/big.js', 'src/b.js', 'not/in/scope.js']);
      expect(validateScanResult(result).ok).toBe(true);
      expect(result.notAnalyzed).toEqual({
        counts: { 'too-large': 2 },
        files: [
          { path: 'src/b.js', reason: 'too-large' },
          { path: 'src/big.js', reason: 'too-large' },
        ],
      });
      expect(result.analyzers?.find((a) => a.id === 'reader')?.status).toBe('ran');
      expect(result.files).toBe(3);
    });

    it('lists them with the other reasons under one 100-file cap', async () => {
      const many = Array.from({ length: 105 }, (_, i) => `m/${String(1000 + i)}.js`);
      const result = await scanUnread(many, [...many, 'a.min.js']);
      expect(result.notAnalyzed?.counts).toEqual({ generated: 1, 'too-large': 105 });
      expect(result.notAnalyzed?.files).toHaveLength(100);
      expect(result.notAnalyzed?.files.every((file) => file.reason === 'too-large')).toBe(true);
    });

    it('lists them first, so a crowd of other left-out files cannot push their names off the list', async () => {
      const crowd = Array.from({ length: 105 }, (_, i) => `a/${String(1000 + i)}.min.js`);
      const result = await scanUnread(['src/big.js'], [...crowd, 'src/big.js']);
      expect(result.notAnalyzed?.counts).toEqual({ generated: 105, 'too-large': 1 });
      expect(result.notAnalyzed?.files[0]).toEqual({ path: 'src/big.js', reason: 'too-large' });
      expect(result.notAnalyzed?.files[1]).toEqual({ path: 'a/1000.min.js', reason: 'generated' });
    });

    it('is byte-identical when run twice, whatever the order reported', async () => {
      const first = JSON.stringify(await scanUnread(['src/big.js', 'src/b.js']));
      const second = JSON.stringify(await scanUnread(['src/b.js', 'src/big.js']));
      expect(second).toBe(first);
    });
  });

  it('is byte-identical when run twice, whatever the input order', async () => {
    const files = ['b.min.js', 'a.min.js', 'src/a.ts'];
    const first = JSON.stringify(await scan(files, ['n/node_modules/b.js', 'n/node_modules/a.js']));
    const second = JSON.stringify(
      await scan(files.toReversed(), ['n/node_modules/a.js', 'n/node_modules/b.js']),
    );
    expect(second).toBe(first);
  });
});
