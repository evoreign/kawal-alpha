import { describe, expect, it } from 'vitest';

import type { CallGraph } from '@kawal/adapter-sdk';

import { summarizeCallGraph } from './summary.ts';

const fn = (id: string) => ({ id, file: `${id}.ts`, name: id, startLine: 1, endLine: 2 });

describe('FR-REACH-01: the call graph in the scan result', () => {
  const graph: CallGraph = {
    functions: ['b', 'a', 'c'].map(fn),
    calls: [
      { from: 'b', to: 'c' },
      { from: 'a', to: 'b' },
    ],
    entries: [{ function: 'a', method: 'GET', path: '/a', guards: [], public: false }],
  };

  it('is nothing when no adapter found a function', () => {
    expect(summarizeCallGraph([])).toBeUndefined();
    expect(summarizeCallGraph([{ functions: [], calls: [], entries: [] }])).toBeUndefined();
  });

  it('merges the graphs of several adapters, sorted, and says it is complete', () => {
    const other: CallGraph = { functions: [fn('z')], calls: [], entries: [] };
    const summary = summarizeCallGraph([other, graph]);
    expect(summary?.truncated).toBe(false);
    expect(summary?.functions.map((f) => f.id)).toEqual(['a', 'b', 'c', 'z']);
    expect(summary?.calls).toEqual([
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ]);
    expect(summarizeCallGraph([graph, other])).toEqual(summary);
  });

  it('when too large, keeps what the route handlers reach first and flags it', () => {
    const big: CallGraph = {
      functions: ['a', 'b', 'c', 'x', 'y', 'z'].map(fn),
      calls: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
        { from: 'x', to: 'y' },
      ],
      entries: [{ function: 'a', method: 'GET', path: '/a', guards: [], public: false }],
    };
    const summary = summarizeCallGraph([big], { functions: 4, calls: 10 });
    expect(summary?.truncated).toBe(true);
    // a, b, c are reachable from the route; one more of the rest fills the limit.
    expect(summary?.functions.map((f) => f.id)).toEqual(['a', 'b', 'c', 'x']);
    expect(summary?.calls).toEqual([
      { from: 'a', to: 'b' },
      { from: 'b', to: 'c' },
    ]);
    expect(summary?.entries).toHaveLength(1);
  });

  it('also cuts by the call limit', () => {
    const summary = summarizeCallGraph([graph], { functions: 10, calls: 1 });
    expect(summary?.truncated).toBe(true);
    expect(summary?.calls).toHaveLength(1);
  });
});
