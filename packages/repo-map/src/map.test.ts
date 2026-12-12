import type { Route } from '@kawal/adapter-sdk';
import type { DependencyFact, Finding } from '@kawal/core';
import { describe, expect, it } from 'vitest';

import { buildRepoMap, MAX_HUBS, MAX_MODULES } from './map.ts';
import type { RepoMapInput } from './map.ts';

const route = (file: string, over: Partial<Route> = {}): Route => ({
  framework: 'x',
  method: 'GET',
  path: '/a',
  file,
  startLine: 1,
  endLine: 1,
  group: file,
  guards: [],
  public: false,
  ...over,
});
const fn = (file: string, name: string, line = 1) => ({
  id: `${file}:${String(line)}:1`,
  file,
  name,
  startLine: line,
});
const base: RepoMapInput = {
  files: [],
  changeScan: false,
  routes: [],
  findings: [],
  dependencies: [],
};
const sinkFinding = (tier: string, file: string, line: number): Finding =>
  ({
    title: 'SQL injection',
    tier,
    status: 'new',
    location: { file, startLine: line, endLine: line },
    path: [{ location: { file, startLine: line, endLine: line }, role: 'sink' }],
  }) as unknown as Finding;
const dep = (name: string, over: Partial<DependencyFact> = {}): DependencyFact => ({
  ecosystem: 'npm',
  name,
  version: '1.0.0',
  direct: true,
  scope: 'prod',
  ...over,
});

describe('FR-MAP-01: a bounded repo map of the scanned files', () => {
  it('groups files, functions and routes by directory, and counts unguarded routes', () => {
    const map = buildRepoMap({
      ...base,
      files: ['src/routes/a.ts', 'src/routes/b.ts', 'src/db/c.ts', 'index.ts'],
      routes: [
        route('src/routes/a.ts'),
        route('src/routes/a.ts', { guards: ['auth'] }),
        route('src/routes/b.ts', { public: true }),
      ],
      callGraph: { functions: [fn('src/db/c.ts', 'q'), fn('src/routes/a.ts', 'h')], calls: [] },
    });
    expect(map.scope).toBe('all_files');
    expect(map.modules).toEqual([
      { path: 'src/routes', files: 2, functions: 1, routes: 3, unguardedRoutes: 1 },
      { path: 'src/db', files: 1, functions: 1, routes: 0, unguardedRoutes: 0 },
      { path: '.', files: 1, functions: 0, routes: 0, unguardedRoutes: 0 },
    ]);
  });

  it('says a change scan covers the changed files', () => {
    expect(buildRepoMap({ ...base, changeScan: true }).scope).toBe('changed_files');
  });

  it('lists hubs by distinct callers and ignores self calls', () => {
    const a = fn('src/a.ts', 'a');
    const b = fn('src/b.ts', 'b');
    const util = fn('src/u.ts', 'util');
    const map = buildRepoMap({
      ...base,
      callGraph: {
        functions: [a, b, util],
        calls: [
          { from: a.id, to: util.id },
          { from: b.id, to: util.id },
          { from: b.id, to: util.id },
          { from: util.id, to: util.id },
          { from: a.id, to: b.id },
        ],
      },
    });
    expect(map.hubs.map((h) => [h.name, h.callers])).toEqual([
      ['util', 2],
      ['b', 1],
    ]);
  });

  it('FR-MAP-01: does not count callers in tests, nor list a helper that lives in a test file', () => {
    const a = fn('src/a.ts', 'a');
    const util = fn('src/u.ts', 'util');
    const lonely = fn('src/l.ts', 'onlyTested');
    const test = fn('src/a.test.ts', 'itWorks');
    const helper = fn('test/helpers.ts', 'setup');
    const map = buildRepoMap({
      ...base,
      callGraph: {
        functions: [a, util, lonely, test, helper],
        calls: [
          { from: a.id, to: util.id },
          { from: test.id, to: util.id },
          { from: test.id, to: lonely.id },
          { from: test.id, to: helper.id },
          { from: a.id, to: helper.id },
        ],
      },
    });
    expect(map.hubs.map((h) => [h.name, h.callers])).toEqual([['util', 1]]);
  });

  it('lists sinks worst tier first and skips findings without a path', () => {
    const noPath = { ...sinkFinding('block', 'x.ts', 1), path: undefined } as unknown as Finding;
    const map = buildRepoMap({
      ...base,
      findings: [sinkFinding('info', 'a.ts', 1), sinkFinding('block', 'z.ts', 9), noPath],
    });
    expect(map.sinks.map((s) => [s.tier, s.file])).toEqual([
      ['block', 'z.ts'],
      ['info', 'a.ts'],
    ]);
  });

  it('lists direct production dependencies once each', () => {
    const map = buildRepoMap({
      ...base,
      dependencies: [
        dep('b'),
        dep('a'),
        dep('a'),
        dep('dev-only', { scope: 'dev' }),
        dep('indirect', { direct: false }),
      ],
    });
    expect(map.dependencies.map((d) => d.name)).toEqual(['a', 'b']);
  });

  it('stays within its limits and gives the same bytes for the same facts', () => {
    const files = Array.from({ length: 100 }, (_, i) => `d${String(i)}/f.ts`);
    const functions = Array.from({ length: 40 }, (_, i) =>
      fn(`d${String(i)}/f.ts`, `f${String(i)}`),
    );
    const calls = functions.slice(1).map((f) => ({ from: f.id, to: functions[0]?.id ?? '' }));
    const input = { ...base, files, callGraph: { functions, calls } };
    const map = buildRepoMap(input);
    expect(map.modules).toHaveLength(MAX_MODULES);
    expect(map.hubs.length).toBeLessThanOrEqual(MAX_HUBS);
    const reversed = buildRepoMap({
      ...input,
      files: files.toReversed(),
      callGraph: { functions: functions.toReversed(), calls: calls.toReversed() },
    });
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(map));
  });
});
