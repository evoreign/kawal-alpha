import { describe, expect, it } from 'vitest';

import { traceDependencies } from './dependency-paths.ts';

const trace = (
  edges: Record<string, string[]>,
  prodRoots: string[],
  devRoots: string[],
): Record<string, string> =>
  Object.fromEntries(
    [
      ...traceDependencies({
        edges: new Map(Object.entries(edges)),
        prodRoots,
        devRoots,
        nameOf: (id) => id.split('@')[0] ?? id,
      }),
    ].map(([id, t]) => [id, `${t.scope}: ${t.via.join(' > ')}`]),
  );

describe('FR-SCA-01: why a dependency is installed', () => {
  it('gives the shortest chain from a declared dependency, and marks dev-only packages', () => {
    expect(
      trace(
        {
          'express@4': ['qs@6', 'body-parser@1'],
          'body-parser@1': ['qs@6', 'bytes@3'],
          'webpack@5': ['ws@8'],
          'ws@8': ['bytes@3'],
        },
        ['express@4'],
        ['webpack@5'],
      ),
    ).toEqual({
      'express@4': 'prod: express',
      'qs@6': 'prod: express > qs',
      'body-parser@1': 'prod: express > body-parser',
      'bytes@3': 'prod: express > body-parser > bytes',
      'webpack@5': 'dev: webpack',
      'ws@8': 'dev: webpack > ws',
    });
  });

  it('counts a package prod when any production chain reaches it, and handles cycles', () => {
    expect(
      trace({ 'a@1': ['b@1'], 'b@1': ['a@1', 'c@1'], 'd@1': ['c@1'] }, ['a@1'], ['d@1']),
    ).toMatchObject({ 'c@1': 'prod: a > b > c', 'd@1': 'dev: d' });
  });

  it('leaves out packages no root leads to, and shortens a very long chain', () => {
    const edges: Record<string, string[]> = {};
    for (let i = 0; i < 12; i++) {
      edges[`p${String(i)}@1`] = [`p${String(i + 1)}@1`];
    }
    const result = trace({ ...edges, 'orphan@1': [] }, ['p0@1'], []);
    expect(result['orphan@1']).toBeUndefined();
    expect(result['p12@1']).toBe('prod: p0 > p1 > p2 > p3 > p4 > p5 > … > p12');
  });

  it('is the same whatever order the roots and edges come in', () => {
    const a = trace({ 'x@1': ['z@1', 'y@1'], 'y@1': ['w@1'], 'z@1': ['w@1'] }, ['x@1'], []);
    const b = trace({ 'z@1': ['w@1'], 'y@1': ['w@1'], 'x@1': ['y@1', 'z@1'] }, ['x@1'], []);
    expect(a).toEqual(b);
    expect(a['w@1']).toBe('prod: x > y > w');
  });
});
