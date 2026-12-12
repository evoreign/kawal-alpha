import { describe, expect, it } from 'vitest';

import type { CallGraph } from '@kawal/adapter-sdk';
import { computeFingerprint, scoreRisk, validateFinding } from '@kawal/core';
import type { Finding } from '@kawal/core';

import { applyReachability } from './reach.ts';

const fn = (id: string, name: string, file: string, startLine: number, endLine: number) => ({
  id,
  name,
  file,
  startLine,
  endLine,
});

/**
 *   GET /a (guarded)   handler   (src/c.ts 1-9)    -> service (src/s.ts 1-20)
 *   POST /b (open)     handlerB  (src/c.ts 10-19)  -> service
 *   orphan (src/o.ts 1-9) calls nothing and nothing calls it
 */
const GRAPH: CallGraph = {
  functions: [
    fn('c1', 'C.handler', 'src/c.ts', 1, 9),
    fn('c2', 'C.handlerB', 'src/c.ts', 10, 19),
    fn('s1', 'S.query', 'src/s.ts', 1, 20),
    fn('s2', 'S.inner', 'src/s.ts', 5, 8),
    fn('o1', 'orphan', 'src/o.ts', 1, 9),
  ],
  calls: [
    { from: 'c1', to: 's1' },
    { from: 'c2', to: 's1' },
    { from: 's1', to: 's2' },
  ],
  entries: [
    { function: 'c1', method: 'GET', path: '/a', guards: ['AuthGuard'], public: false },
    { function: 'c2', method: 'POST', path: '/b', guards: [], public: false },
  ],
};

const finding = (file: string, line: number, kind: Finding['kind'] = 'taint'): Finding => {
  const base = 8.8;
  const { risk, tier, terms } = scoreRisk({ base, reachability: 'unknown' });
  return {
    id: `${kind}-0000000000000000`,
    fingerprint: computeFingerprint({
      kind: 'taint',
      ruleId: 'r',
      normalizedSource: '',
      normalizedSink: `${file}:${String(line)}`,
      sinkSymbol: file,
    }),
    kind,
    coverageTier: 3,
    title: 't',
    location: { file, startLine: line, endLine: line },
    evidence: [{ analyzer: 'opengrep', ruleId: 'r', data: {} }],
    scores: {
      reachability: 'unknown',
      exposure: 'unknown',
      risk,
      inputs: { ...terms, severitySource: 'cwe:CWE-89' },
    },
    decisions: [],
    tier,
    status: 'baseline',
    introducedBy: 'base',
  };
};

const apply = (findings: Finding[]) =>
  applyReachability({ findings, graphs: [GRAPH], analyzer: 'reachability@0.0.0' });

describe('FR-REACH-01: findings reached from route handlers', () => {
  it('scores a finding reached by an open route as reachable and unauthenticated', () => {
    const [reached] = apply([finding('src/s.ts', 12)]);
    expect(reached?.scores).toMatchObject({
      reachability: 'reachable',
      exposure: 'unauthenticated',
    });
    // 88 base, +15 for an open route, nothing taken off: 100 (capped).
    expect(reached?.scores.risk).toBe(100);
    expect(reached?.tier).toBe('block');
    expect(validateFinding(reached).ok).toBe(true);
  });

  it('records the routes and the chain, shortest first, in the evidence', () => {
    const [reached] = apply([finding('src/s.ts', 6)]);
    const data = reached?.evidence.at(-1)?.data as { routes: { route: string; chain: string[] }[] };
    expect(reached?.evidence.at(-1)?.ruleId).toBe('reachability.route');
    expect(data.routes.map((r) => [r.route, r.chain])).toEqual([
      ['GET /a', ['C.handler', 'S.query', 'S.inner']],
      ['POST /b', ['C.handlerB', 'S.query', 'S.inner']],
    ]);
  });

  it('calls a finding authenticated when every route reaching it is guarded', () => {
    const [reached] = apply([finding('src/c.ts', 5)]);
    expect(reached?.scores).toMatchObject({ reachability: 'reachable', exposure: 'authenticated' });
    expect(reached?.scores.risk).toBe(88);
  });

  it('leaves a finding no route reaches as it was, since the graph may be incomplete', () => {
    const before = finding('src/o.ts', 3);
    expect(apply([before])).toEqual([before]);
    const elsewhere = finding('src/none.ts', 3);
    expect(apply([elsewhere])).toEqual([elsewhere]);
  });

  it('only scores code findings, and never changes identity', () => {
    const secret = finding('src/s.ts', 12, 'secret');
    const code = finding('src/s.ts', 12);
    const out = apply([secret, code]);
    expect(out[0]).toEqual(secret);
    expect(out[1]?.fingerprint).toBe(code.fingerprint);
    expect(out[1]?.id).toBe(code.id);
  });

  it('does nothing without a route handler in the graph', () => {
    const before = finding('src/s.ts', 12);
    const out = applyReachability({
      findings: [before],
      graphs: [{ ...GRAPH, entries: [] }],
      analyzer: 'reachability@0.0.0',
    });
    expect(out).toEqual([before]);
  });

  it('stops on a cycle', () => {
    const cyclic: CallGraph = {
      ...GRAPH,
      calls: [...GRAPH.calls, { from: 's2', to: 's1' }],
    };
    const out = applyReachability({
      findings: [finding('src/s.ts', 6)],
      graphs: [cyclic],
      analyzer: 'reachability@0.0.0',
    });
    expect(out[0]?.scores.reachability).toBe('reachable');
  });
});
