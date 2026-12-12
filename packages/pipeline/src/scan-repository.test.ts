// ADR-019 step 2: a change scan that is given the whole repository's map scores and compares
// with it, and still reports findings only on the change.
import { describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION } from '@kawal/adapter-sdk';
import type { CallGraph, LanguageAdapter, RepoReader, Route } from '@kawal/adapter-sdk';
import { computeFingerprint, DEFAULT_CONFIG } from '@kawal/core';
import type { Finding } from '@kawal/core';

import { runScan } from './scan.ts';
import type { RepositoryMap } from './scan.ts';
import { buildStructure } from './structure.ts';

/**
 * A tiny language: one directive per line.
 * `route <path> <guards|-> `, `fn <name>`, `call <name>`, `entry <name>`. All routes share one
 * group, as the routes of a router mounted from several files would.
 */
const adapter: LanguageAdapter = {
  id: 'toy',
  version: '1.0.0',
  protocolVersion: PROTOCOL_VERSION,
  coverage: () => ({ providers: ['normalizer', 'frameworks', 'callGraph'] }),
  detect: ({ files }) =>
    Promise.resolve({ files: files.filter((f) => f.endsWith('.ts')).toSorted(), ecosystems: [] }),
  normalizeSlice: ({ source, range }) =>
    Promise.resolve(source.split('\n')[range.startLine - 1] ?? ''),
  frameworks: {
    routes: async (repo: RepoReader) => {
      const routes: Route[] = [];
      for (const file of repo.files) {
        const lines = (await repo.readText(file)).split('\n');
        lines.forEach((line, i) => {
          const [word, path, guards] = line.split(' ');
          if (word === 'route' && path !== undefined) {
            routes.push({
              framework: 'toy',
              method: 'GET',
              path,
              file,
              startLine: i + 1,
              endLine: i + 1,
              group: 'api',
              guards: guards === undefined || guards === '-' ? [] : guards.split(','),
              public: false,
            });
          }
        });
      }
      return routes;
    },
  },
  callGraph: {
    build: async (repo: RepoReader): Promise<CallGraph> => {
      const functions: CallGraph['functions'][number][] = [];
      const calls: { from: string; to: string }[] = [];
      const wanted: { from: string; name: string }[] = [];
      const entries: CallGraph['entries'][number][] = [];
      for (const file of repo.files) {
        let current = '';
        for (const [i, line] of (await repo.readText(file)).split('\n').entries()) {
          const [word, name] = line.split(' ');
          if (word === 'fn' && name !== undefined) {
            current = `${file}:${name}`;
            functions.push({ id: current, name, file, startLine: i + 1, endLine: i + 9 });
          } else if (word === 'call' && name !== undefined) {
            wanted.push({ from: current, name });
          } else if (word === 'entry') {
            entries.push({
              function: current,
              method: 'GET',
              path: '/x',
              guards: [],
              public: false,
            });
          }
        }
      }
      for (const { from, name } of wanted) {
        const target = functions.find((f) => f.name === name);
        if (target !== undefined) {
          calls.push({ from, to: target.id });
        }
      }
      return { functions, calls, entries };
    },
  },
};

const FILES: Record<string, string> = {
  // Unchanged: the handler that reaches the changed function, and two guarded routes.
  'src/handler.ts': 'fn handler\nentry\ncall vuln\nroute /a requireAuth\nroute /b requireAuth\n',
  // Changed.
  'src/changed.ts': 'fn vuln\nsink\nroute /c -\n',
};
const CHANGED = ['src/changed.ts'];
const ALL = Object.keys(FILES).toSorted();

const taint = (file: string, line: number): Finding => ({
  id: 'taint-0000000000000000',
  fingerprint: computeFingerprint({
    kind: 'taint',
    ruleId: 'r',
    normalizedSource: '',
    normalizedSink: `${file}${String(line)}`,
    sinkSymbol: file,
  }),
  kind: 'taint',
  coverageTier: 3,
  title: 't',
  location: { file, startLine: line, endLine: line },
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

const readText = (path: string) => Promise.resolve(FILES[path] ?? '');

async function mapOf(): Promise<RepositoryMap> {
  return (
    await buildStructure({ files: ALL, config: DEFAULT_CONFIG, adapters: [adapter], readText })
  ).map;
}

type Delta = NonNullable<Parameters<typeof runScan>[0]['delta']>;
const scan = (repository?: RepositoryMap, delta?: Partial<Delta>, files = CHANGED) =>
  runScan({
    files,
    config: DEFAULT_CONFIG,
    configSource: null,
    adapters: [adapter],
    kawalVersion: '0.0.0',
    readText,
    analyzers: [
      {
        id: 'code',
        // Also reports outside the change: must be dropped.
        run: () =>
          Promise.resolve({
            findings: [taint('src/changed.ts', 2), taint('src/handler.ts', 3)],
          }),
      },
    ],
    ...(delta === undefined
      ? {}
      : { delta: { mergeBase: 'a'.repeat(40), baseline: [], ...delta } }),
    ...(repository === undefined ? {} : { repository }),
  });

const route = (file: string, path: string, guards: string[], startLine: number): Route => ({
  framework: 'toy',
  method: 'GET',
  path,
  file,
  startLine,
  endLine: startLine,
  group: 'api',
  guards,
  public: false,
});

describe('FR-REACH-01: the whole repository scores a change', () => {
  it('scores a finding reachable from a route in an unchanged file, only with the map', async () => {
    const without = await scan();
    const code = (r: Awaited<ReturnType<typeof scan>>) =>
      r.findings.find((f) => f.kind === 'taint');
    expect(code(without)?.scores.reachability).toBe('unknown');
    const withMap = await scan(await mapOf());
    expect(code(withMap)?.scores).toMatchObject({
      reachability: 'reachable',
      exposure: 'unauthenticated',
    });
    expect(code(withMap)?.tier).toBe('block');
  });

  it('keeps the facts of the change: the graph fact still covers the changed files only', async () => {
    const without = await scan();
    const withMap = await scan(await mapOf());
    expect(withMap.facts?.callGraph).toEqual(without.facts?.callGraph);
    expect(withMap.facts?.routes).toEqual(without.facts?.routes);
  });

  it('reports nothing outside the changed files', async () => {
    const result = await scan(await mapOf());
    expect(result.findings.every((f) => CHANGED.includes(f.location.file))).toBe(true);
    expect(result.files).toBe(1);
  });
});

describe('FR-AUTH-04: a changed route is compared with siblings across the repository', () => {
  const authz = (r: Awaited<ReturnType<typeof scan>>) =>
    r.findings.filter((f) => f.kind === 'authz');

  it('flags the open route only when its siblings in unchanged files are visible', async () => {
    expect(authz(await scan())).toEqual([]);
    const found = authz(await scan(await mapOf()));
    expect(found.map((f) => [f.location.file, f.location.startLine])).toEqual([
      ['src/changed.ts', 3],
    ]);
  });
});

describe('FR-AUTH-05: what the change introduced, with the whole repository visible', () => {
  const baseOpen = [route('src/changed.ts', '/c', [], 3)];
  const authz = (r: Awaited<ReturnType<typeof scan>>) =>
    r.findings.filter((f) => f.kind === 'authz');

  it('keeps a route that was already open at the merge base as baseline', async () => {
    const found = authz(await scan(await mapOf(), { baseRoutes: baseOpen }));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ status: 'baseline', introducedBy: 'base' });
  });

  it('calls a newly added open route new', async () => {
    const found = authz(await scan(await mapOf(), { baseRoutes: [] }));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ status: 'new', introducedBy: 'pr' });
  });

  it('calls a route that lost its guard in the change new', async () => {
    const found = authz(
      await scan(await mapOf(), {
        baseRoutes: [route('src/changed.ts', '/c', ['requireAuth'], 3)],
      }),
    );
    expect(found.every((f) => f.status === 'new')).toBe(true);
    expect(found.length).toBeGreaterThan(0);
  });
});

describe('FR-REACH-01: without a map nothing changes', () => {
  it('is deterministic, and a map of only the changed files gives the same result as none', async () => {
    const plain = await scan(undefined, { baseRoutes: [] });
    expect(JSON.stringify(await scan(undefined, { baseRoutes: [] }))).toBe(JSON.stringify(plain));
    const narrow = (
      await buildStructure({
        files: CHANGED,
        config: DEFAULT_CONFIG,
        adapters: [adapter],
        readText,
      })
    ).map;
    expect(JSON.stringify(await scan(narrow, { baseRoutes: [] }))).toBe(JSON.stringify(plain));
    const whole = await mapOf();
    expect(JSON.stringify(await scan(whole, { baseRoutes: [] }))).toBe(
      JSON.stringify(await scan(whole, { baseRoutes: [] })),
    );
  });
});
