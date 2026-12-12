import type { EntryPoint, FunctionFact, Route } from '@kawal/adapter-sdk';
import type { DependencyFact, Finding } from '@kawal/core';
import { describe, expect, it } from 'vitest';

import { diffFacts, MAX_ENTRIES } from './diff.ts';
import type { DiffSide } from './diff.ts';

function route(over: Partial<Route> = {}): Route {
  return {
    framework: 'express',
    method: 'GET',
    path: '/a',
    file: 'src/r.ts',
    startLine: 3,
    endLine: 5,
    group: 'src/r.ts:router',
    guards: [],
    public: false,
    ...over,
  };
}

function fn(name: string, line: number, over: Partial<FunctionFact> = {}): FunctionFact {
  return {
    id: `src/s.ts:${String(line)}:1`,
    file: 'src/s.ts',
    name,
    startLine: line,
    endLine: line + 2,
    ...over,
  };
}

function side(over: Partial<DiffSide> = {}): DiffSide {
  return { routes: [], dependencies: [], ...over };
}

function graph(
  functions: FunctionFact[],
  calls: [string, string][] = [],
  entries: EntryPoint[] = [],
  truncated = false,
): NonNullable<DiffSide['callGraph']> {
  return { truncated, functions, calls: calls.map(([from, to]) => ({ from, to })), entries };
}

function entry(fnId: string, method = 'POST', path = '/pay'): EntryPoint {
  return { function: fnId, method, path, guards: [], public: false };
}

function dep(name: string, version: string, over: Partial<DependencyFact> = {}): DependencyFact {
  return { ecosystem: 'npm', name, version, direct: true, scope: 'prod', ...over };
}

function taint(fingerprint: string, status: Finding['status'], withPath = true): Finding {
  return {
    id: `taint-${fingerprint.slice(0, 8)}`,
    fingerprint,
    kind: 'taint',
    coverageTier: 3,
    title: 'SQL injection',
    location: { file: 'src/db.ts', startLine: 9, endLine: 9 },
    evidence: [{ analyzer: 'taint', ruleId: 'x' }],
    scores: { reachability: 'unknown', exposure: 'unknown', risk: 5, inputs: {} },
    decisions: [],
    tier: 'warn',
    status,
    introducedBy: 'head',
    ...(withPath
      ? {
          path: [
            { location: { file: 'src/a.ts', startLine: 2, endLine: 2 }, role: 'source' as const },
            { location: { file: 'src/db.ts', startLine: 9, endLine: 9 }, role: 'sink' as const },
          ],
        }
      : {}),
  } as unknown as Finding;
}

const kinds = (result: ReturnType<typeof diffFacts>): string[] => result.entries.map((e) => e.kind);

describe('FR-DIFF-01: a facts diff with stable, sorted entries', () => {
  it('is empty when nothing changed structurally', () => {
    const same = side({ routes: [route()], dependencies: [dep('a', '1.0.0')] });
    expect(diffFacts({ base: same, head: same, findings: [] })).toEqual({
      truncated: false,
      entries: [],
    });
  });

  it('gives the same bytes for the same inputs, whatever order they arrive in', () => {
    const base = side({ routes: [route({ path: '/x' }), route({ path: '/y' })] });
    const head = side({ routes: [route({ path: '/z' }), route({ path: '/w' })] });
    const first = diffFacts({ base, head, findings: [] });
    const second = diffFacts({
      base: side({ routes: base.routes.toReversed() }),
      head: side({ routes: head.routes.toReversed() }),
      findings: [],
    });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.entries.every((e) => /^FD-[0-9a-f]{10}$/.test(e.id))).toBe(true);
    expect(kinds(first)).toEqual(['route_added', 'route_added', 'route_removed', 'route_removed']);
  });

  it('cuts at the limit and says so', () => {
    const head = side({
      routes: Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => route({ path: `/r${String(i)}` })),
    });
    const result = diffFacts({ base: side(), head, findings: [] });
    expect(result.entries).toHaveLength(MAX_ENTRIES);
    expect(result.truncated).toBe(true);
  });
});

describe('FR-DIFF-02: routes and guards', () => {
  it('reports an added route and a removed route', () => {
    const result = diffFacts({
      base: side({ routes: [route({ path: '/old' })] }),
      head: side({ routes: [route({ path: '/new' })] }),
      findings: [],
    });
    expect(result.entries.map((e) => [e.kind, e.subject])).toEqual([
      ['route_added', 'GET /new'],
      ['route_removed', 'GET /old'],
    ]);
  });

  it('reports a lost guard once, pointing at the finding that says the same', () => {
    const finding = {
      ...taint('a'.repeat(64), 'new', false),
      kind: 'authz',
      location: { file: 'src/r.ts', startLine: 3, endLine: 3 },
      evidence: [{ analyzer: 'authz', ruleId: 'authz.guard-removed' }],
    } as unknown as Finding;
    const result = diffFacts({
      base: side({ routes: [route({ guards: ['checkOwner', 'requireAuth'] })] }),
      head: side({ routes: [route({ guards: ['requireAuth'] })] }),
      findings: [finding],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      kind: 'guard_removed',
      subject: 'GET /a',
      before: 'checkOwner, requireAuth',
      after: 'requireAuth',
      findingFingerprint: 'a'.repeat(64),
    });
  });

  it('reports an added guard', () => {
    const result = diffFacts({
      base: side({ routes: [route()] }),
      head: side({ routes: [route({ guards: ['requireAuth'] })] }),
      findings: [],
    });
    expect(kinds(result)).toEqual(['guard_added']);
  });

  it('reports a route made public, even if it had no guard before', () => {
    const result = diffFacts({
      base: side({ routes: [route()] }),
      head: side({ routes: [route({ public: true })] }),
      findings: [],
    });
    expect(kinds(result)).toEqual(['route_made_public']);
  });

  it('does not call a route removed or added when it only moved to another router', () => {
    const result = diffFacts({
      base: side({ routes: [route({ group: 'src/r.ts:router' })] }),
      head: side({ routes: [route({ group: 'src/other.ts:router', file: 'src/other.ts' })] }),
      findings: [],
    });
    expect(result.entries).toEqual([]);
  });
});

describe('FR-DIFF-03: reachability, taint paths, callers', () => {
  const caller = fn('handler', 1);
  const target = fn('refund', 10);

  it('says newly reachable when a route now reaches a function that existed, and never "unreachable"', () => {
    const result = diffFacts({
      base: side({ callGraph: graph([caller, target], [], [entry(caller.id)]) }),
      head: side({
        callGraph: graph([caller, target], [[caller.id, target.id]], [entry(caller.id)]),
      }),
      findings: [],
    });
    const entryFound = result.entries.find((e) => e.kind === 'newly_reachable');
    expect(entryFound?.subject).toBe('refund in src/s.ts');
    expect(entryFound?.detail).toContain('POST /pay');
    expect(entryFound?.detail).toContain('not proven');
    expect(entryFound?.detail).not.toMatch(/was unreachable[^.]/);
  });

  it('does not report a function that is new in this change as newly reachable', () => {
    const result = diffFacts({
      base: side({ callGraph: graph([caller], [], [entry(caller.id)]) }),
      head: side({
        callGraph: graph([caller, target], [[caller.id, target.id]], [entry(caller.id)]),
      }),
      findings: [],
    });
    expect(kinds(result)).toEqual([]);
  });

  it('skips a name that appears twice in a file instead of guessing', () => {
    const a = fn('cb', 20);
    const b = fn('cb', 30);
    const result = diffFacts({
      base: side({ callGraph: graph([caller, a, b], [], [entry(caller.id)]) }),
      head: side({
        callGraph: graph([caller, a, b], [[caller.id, a.id]], [entry(caller.id)]),
      }),
      findings: [],
    });
    expect(kinds(result)).toEqual([]);
  });

  it('reports a changed number of callers', () => {
    const other = fn('other', 20);
    const result = diffFacts({
      base: side({ callGraph: graph([caller, other, target], [[caller.id, target.id]]) }),
      head: side({
        callGraph: graph(
          [caller, other, target],
          [
            [caller.id, target.id],
            [other.id, target.id],
          ],
        ),
      }),
      findings: [],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ kind: 'callers_changed', before: '1', after: '2' });
  });

  it('FR-DIFF-03: does not count callers that are tests, nor report a helper that lives in a test file', () => {
    const target = fn('target', 30);
    const caller = fn('caller', 10);
    const test = fn('itCalls', 40, { file: 'src/s.test.ts', id: 'src/s.test.ts:40:1' });
    const helper = fn('setup', 50, { file: 'tests/helpers.ts', id: 'tests/helpers.ts:50:1' });
    const result = diffFacts({
      base: side({
        callGraph: graph([caller, target, test, helper], [[caller.id, target.id]]),
      }),
      head: side({
        callGraph: graph(
          [caller, target, test, helper],
          [
            [caller.id, target.id],
            // A new test and a new use of the test helper: neither says anything about the application.
            [test.id, target.id],
            [test.id, helper.id],
          ],
        ),
      }),
      findings: [],
    });
    expect(result.entries).toEqual([]);
  });

  it('does not compare caller counts of a graph that was cut', () => {
    const result = diffFacts({
      base: side({ callGraph: graph([caller, target], [], [], true) }),
      head: side({ callGraph: graph([caller, target], [[caller.id, target.id]]) }),
      findings: [],
    });
    expect(kinds(result)).toEqual([]);
  });

  it('reports a taint path that is new, and not one that was already there', () => {
    const result = diffFacts({
      base: side(),
      head: side(),
      findings: [
        taint('b'.repeat(64), 'new'),
        taint('c'.repeat(64), 'baseline'),
        taint('d'.repeat(64), 'new', false),
      ],
    });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      kind: 'taint_path_added',
      findingFingerprint: 'b'.repeat(64),
    });
    expect(result.entries[0]?.detail).toContain('src/a.ts:2 → src/db.ts:9');
  });
});

describe('FR-DIFF-04: signature changes', () => {
  it('reports a changed parameter list when both sides record it', () => {
    const result = diffFacts({
      base: side({ callGraph: graph([fn('pay', 1, { params: ['amount'] })]) }),
      head: side({ callGraph: graph([fn('pay', 1, { params: ['amount', 'currency'] })]) }),
      findings: [],
    });
    expect(result.entries[0]).toMatchObject({
      kind: 'signature_changed',
      before: 'amount',
      after: 'amount, currency',
    });
  });

  it('says nothing when a side does not record parameters', () => {
    const result = diffFacts({
      base: side({ callGraph: graph([fn('pay', 1)]) }),
      head: side({ callGraph: graph([fn('pay', 1, { params: ['a'] })]) }),
      findings: [],
    });
    expect(result.entries).toEqual([]);
  });
});

describe('FR-DIFF-05: dependency changes', () => {
  it('reports an addition, a removal and a version change', () => {
    const result = diffFacts({
      base: side({ dependencies: [dep('lodash', '4.17.15'), dep('left-pad', '1.0.0')] }),
      head: side({
        dependencies: [
          dep('lodash', '4.17.21'),
          dep('express', '4.19.0', { direct: false, scope: 'dev' }),
        ],
      }),
      findings: [],
    });
    expect(result.entries.map((e) => [e.kind, e.subject])).toEqual([
      ['dependency_added', 'express (npm)'],
      ['dependency_removed', 'left-pad (npm)'],
      ['dependency_version_changed', 'lodash (npm)'],
    ]);
    expect(result.entries[0]?.detail).toContain('indirect, development only');
    expect(result.entries[2]).toMatchObject({ before: '4.17.15', after: '4.17.21' });
  });
});
