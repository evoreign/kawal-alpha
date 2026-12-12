import type { EntryPoint } from '@kawal/adapter-sdk';
import type { FactsDiffEntry, Finding } from '@kawal/core';
import { describe, expect, it } from 'vitest';

import { MAX_FUNCTIONS, rankChange } from './score.ts';
import type { RiskInput } from './score.ts';

function fn(file: string, name: string, startLine: number, endLine = startLine + 4) {
  return { id: `${file}:${String(startLine)}:1`, file, name, startLine, endLine };
}

function entry(
  functionId: string,
  method = 'POST',
  path = '/pay',
  guards: string[] = [],
): EntryPoint {
  return { function: functionId, method, path, guards, public: false };
}

function input(over: Partial<RiskInput> & Pick<RiskInput, 'callGraph'>): RiskInput {
  return { findings: [], diff: [], ...over };
}

function graph(
  functions: ReturnType<typeof fn>[],
  calls: [string, string][] = [],
  entries: EntryPoint[] = [],
): RiskInput['callGraph'] {
  return { truncated: false, functions, calls: calls.map(([from, to]) => ({ from, to })), entries };
}

function finding(over: Record<string, unknown>): Finding {
  return {
    id: 'x',
    fingerprint: 'f'.repeat(64),
    kind: 'taint',
    coverageTier: 3,
    title: 'SQL injection',
    location: { file: 'src/pay.ts', startLine: 12, endLine: 12 },
    evidence: [{ analyzer: 'a', ruleId: 'r', data: {} }],
    scores: { reachability: 'unknown', exposure: 'unknown', risk: 5, inputs: {} },
    decisions: [],
    tier: 'warn',
    status: 'new',
    introducedBy: 'head',
    ...over,
  } as unknown as Finding;
}

const handler = fn('src/pay.ts', 'pay', 10);
const helper = fn('src/util.ts', 'format', 1);

describe('FR-RISK-01: functions are ranked by signals that add up to the score', () => {
  it('scores equal the sum of the signals, with a reason for each', () => {
    const result = rankChange(
      input({
        callGraph: graph([handler, helper], [[handler.id, helper.id]], [entry(handler.id)]),
        findings: [finding({})],
      }),
    );
    for (const f of result.functions) {
      expect(f.score).toBe(f.signals.reduce((sum, s) => sum + s.points, 0));
      expect(f.signals.every((s) => s.detail.length > 0)).toBe(true);
    }
    const top = result.functions[0];
    expect(top?.name).toBe('pay');
    expect(top?.signals.map((s) => s.name)).toEqual([
      'route_reachable',
      'public_route',
      'has_finding',
    ]);
    expect(top?.signals.find((s) => s.name === 'public_route')?.detail).toBe(
      'POST /pay: no guard found',
    );
    // The helper is reached through the handler and called by it.
    expect(result.functions[1]?.signals.map((s) => s.name)).toEqual([
      'route_reachable',
      'public_route',
      'fan_in',
    ]);
  });

  it('puts a route change with a lost guard above a plain helper', () => {
    const diff: FactsDiffEntry[] = [
      {
        id: 'FD-0000000001',
        kind: 'guard_removed',
        subject: 'POST /pay',
        detail: 'requireAuth no longer guards POST /pay',
      },
    ];
    const result = rankChange(
      input({ callGraph: graph([handler, helper], [], [entry(handler.id)]), diff }),
    );
    expect(result.functions.map((f) => f.name)).toEqual(['pay']);
    expect(result.functions[0]?.signals.map((s) => s.name)).toContain('facts_diff');
  });

  it('counts a sink in the function, and counts an old finding for half', () => {
    const sinkFinding = finding({
      location: { file: 'src/a.ts', startLine: 1, endLine: 1 },
      path: [
        { location: { file: 'src/a.ts', startLine: 1, endLine: 1 }, role: 'source' },
        { location: { file: 'src/pay.ts', startLine: 12, endLine: 12 }, role: 'sink' },
      ],
    });
    const old = finding({ status: 'baseline', tier: 'block' });
    const result = rankChange(input({ callGraph: graph([handler]), findings: [sinkFinding, old] }));
    const signals = result.functions[0]?.signals ?? [];
    expect(signals.map((s) => [s.name, s.points])).toEqual([
      ['has_finding', 20],
      ['taint_sink_here', 15],
      ['has_finding', 20],
    ]);
  });

  it('FR-RISK-01: counts only callers in shipped code toward fan-in', () => {
    const shared = fn('src/shared.ts', 'shared', 10);
    const app = fn('src/app.ts', 'app', 1);
    const tests = [1, 2, 3].map((n) => fn('src/shared.test.ts', `it${String(n)}`, n * 10));
    const result = rankChange(
      input({
        callGraph: graph(
          [shared, app, ...tests],
          [[app.id, shared.id], ...tests.map((t): [string, string] => [t.id, shared.id])],
        ),
      }),
    );
    const signal = result.functions
      .find((f) => f.name === 'shared')
      ?.signals.find((s) => s.name === 'fan_in');
    expect(signal?.detail).toBe('1 caller');
    const onlyTests = rankChange(
      input({
        callGraph: graph(
          [shared, ...tests],
          tests.map((t): [string, string] => [t.id, shared.id]),
        ),
      }),
    );
    expect(
      onlyTests.functions.find((f) => f.name === 'shared')?.signals.map((s) => s.name) ?? [],
    ).not.toContain('fan_in');
  });

  it('never scores on a function name', () => {
    const named = fn('src/auth.ts', 'checkAuth', 1);
    expect(rankChange(input({ callGraph: graph([named]) })).functions).toEqual([]);
  });

  it('ignores findings that are ignored or resolved', () => {
    const result = rankChange(
      input({
        callGraph: graph([handler]),
        findings: [finding({ status: 'ignored' }), finding({ status: 'resolved' })],
      }),
    );
    expect(result.functions).toEqual([]);
  });

  it('keeps at most the limit and says it cut', () => {
    const many = Array.from({ length: MAX_FUNCTIONS + 3 }, (_, i) =>
      fn(`src/f${String(i)}.ts`, `f${String(i)}`, 1),
    );
    const result = rankChange(
      input({
        callGraph: graph(
          many,
          [],
          many.map((f) => entry(f.id, 'GET', `/${f.name}`)),
        ),
      }),
    );
    expect(result.functions).toHaveLength(MAX_FUNCTIONS);
    expect(result.truncated).toBe(true);
  });

  it('gives the same bytes for the same facts in any order', () => {
    const a = input({
      callGraph: graph([handler, helper], [[handler.id, helper.id]], [entry(handler.id)]),
    });
    const b = input({
      callGraph: graph([helper, handler], [[handler.id, helper.id]], [entry(handler.id)]),
    });
    expect(JSON.stringify(rankChange(b))).toBe(JSON.stringify(rankChange(a)));
  });
});

describe('FR-RISK-02: areas are files ranked by their functions', () => {
  it('ranks files by the sum of their function scores, with the strongest reasons', () => {
    const result = rankChange(
      input({
        callGraph: graph([handler, helper], [[handler.id, helper.id]], [entry(handler.id)]),
        findings: [finding({})],
      }),
    );
    expect(result.areas.map((a) => a.path)).toEqual(['src/pay.ts', 'src/util.ts']);
    expect(result.areas[0]?.score).toBe(
      result.functions.filter((f) => f.file === 'src/pay.ts').reduce((sum, f) => sum + f.score, 0),
    );
    expect(result.areas[0]?.reasons[0]).toContain('SQL injection');
  });
});

describe('FR-RISK-03: hygiene is discounted, and unknown line ranges are recorded', () => {
  it('scores a test file below a route change', () => {
    const test = fn('test/pay.test.ts', 'pays', 1);
    const result = rankChange(
      input({
        callGraph: graph([handler, test], [], [entry(handler.id), entry(test.id, 'GET', '/t')]),
      }),
    );
    const byName = Object.fromEntries(result.functions.map((f) => [f.name, f]));
    expect(byName.pays?.score).toBe(0);
    expect(byName.pays?.signals.at(-1)?.name).toBe('hygiene_discount');
    expect(byName.pay?.score).toBeGreaterThan(0);
    expect(result.areas.map((a) => a.path)).toEqual(['src/pay.ts']);
  });

  it('counts only the functions the changed lines touch when the ranges are known', () => {
    const other = fn('src/pay.ts', 'other', 30);
    const graphWith = graph(
      [handler, other],
      [],
      [entry(handler.id), entry(other.id, 'GET', '/o')],
    );
    const known = rankChange(
      input({ callGraph: graphWith, changedLines: { 'src/pay.ts': [[11, 11]] } }),
    );
    expect(known.lineRangesKnown).toBe(true);
    expect(known.functions.map((f) => f.name)).toEqual(['pay']);
    const unknown = rankChange(input({ callGraph: graphWith }));
    expect(unknown.lineRangesKnown).toBe(false);
    expect(unknown.functions.map((f) => f.name).toSorted()).toEqual(['other', 'pay']);
  });

  it('counts a file that is not listed as changed throughout', () => {
    const result = rankChange(
      input({
        callGraph: graph([handler], [], [entry(handler.id)]),
        changedLines: { 'src/else.ts': [[1, 1]] },
      }),
    );
    expect(result.functions.map((f) => f.name)).toEqual(['pay']);
  });
});
