import { describe, expect, it } from 'vitest';

import type { Finding, OpengrepResult } from '@kawal/core';

import {
  assemble,
  calleeName,
  callRules,
  forwardedOf,
  summariesOf,
  summaryRule,
} from './interfile.ts';
import type { InterfileGraph, Match, Summary } from './interfile.ts';

const RULE = {
  id: 'js-ts.nosql.query',
  mode: 'taint',
  'pattern-sources': [{ pattern: '$REQ.query' }],
  'pattern-sinks': [{ pattern: '$M.find($Q, ...)' }],
  'pattern-sanitizers': [{ pattern: 'String(...)' }],
};

const fn = (id: string, name: string, params: string[], start = 1, end = 9) => ({
  id,
  file: id.split(':')[0] ?? '',
  name,
  startLine: start,
  endLine: end,
  params,
});

describe('FR-TAINT-01: taint across files, the generated rules', () => {
  it('replaces only the sources with parameters, keeping sinks and sanitizers', () => {
    const rule = summaryRule('js-ts.nosql.query', RULE);
    expect(rule['pattern-sinks']).toEqual(RULE['pattern-sinks']);
    expect(rule['pattern-sanitizers']).toEqual(RULE['pattern-sanitizers']);
    expect(JSON.stringify(rule['pattern-sources'])).toContain('pattern-inside');
    expect(JSON.stringify(rule['pattern-sources'])).not.toContain('$REQ.query');
  });

  it('names the function by its last name part, and refuses a name that is not an identifier', () => {
    expect(calleeName('AllocationsDAO.getByUserId')).toBe('getByUserId');
    expect(calleeName('save')).toBe('save');
    expect(calleeName('(anonymous)')).toBeUndefined();
    expect(calleeName('x"); evil("')).toBeUndefined();
    expect(calleeName('a$b')).toBeUndefined();
  });

  const summary = (name: string, index: number, id = 'a.js:1:1'): Summary => ({
    rule: 'js-ts.nosql.query',
    fn: fn(id, name, ['a', 'b', 'c']),
    index,
    sink: { file: 'a.js', startLine: 3, endLine: 3 },
  });

  it('makes one rule per rule and name, with the rule real sources and sinks at each position', () => {
    const rules = callRules(
      [summary('Dao.get', 1), summary('Dao.get', 0, 'b.js:1:1'), summary('save', 2, 'c.js:1:1')],
      new Map([['js-ts.nosql.query', RULE]]),
    );
    expect(rules).toHaveLength(2);
    for (const rule of rules) {
      // Rule IDs may only hold lowercase letters, digits, dots and dashes.
      expect(rule.id).toMatch(/^[a-z0-9][a-z0-9.-]{0,127}$/);
      expect(rule['pattern-sources']).toEqual(RULE['pattern-sources']);
      expect(rule['pattern-sanitizers']).toEqual(RULE['pattern-sanitizers']);
    }
    const text = JSON.stringify(rules);
    expect(text).toContain('get($ARG, ...)');
    expect(text).toContain('$O.get($A0, $ARG, ...)');
    expect(text).toContain('save($A0, $A1, $ARG, ...)');
  });

  it('skips a summary whose rule is unknown or whose name is not safe', () => {
    expect(callRules([summary('(anonymous)', 0)], new Map([['js-ts.nosql.query', RULE]]))).toEqual(
      [],
    );
    expect(callRules([summary('Dao.get', 0)], new Map())).toEqual([]);
  });
});

describe('FR-TAINT-01: taint across files, the summaries', () => {
  const graph: InterfileGraph = {
    functions: [
      fn('dao.js:1:1', 'Dao', ['db'], 1, 20),
      fn('dao.js:3:3', 'Dao.get', ['userId', 'threshold', 'cb'], 3, 9),
      fn('dao.js:5:5', '(anonymous)', ['row'], 5, 7),
    ],
    calls: [],
  };
  const match = (source: { line: number; text: string }, rule = 'js-ts.nosql.query'): Match => ({
    rule,
    file: 'dao.js',
    startLine: 6,
    endLine: 6,
    source: { file: 'dao.js', startLine: source.line, endLine: source.line },
    sourceText: source.text,
    result: {} as OpengrepResult,
  });

  it('finds the function and the position of the parameter a sink uses', () => {
    const found = summariesOf([match({ line: 6, text: 'threshold' })], graph);
    expect(found.map((s) => [s.fn.name, s.index, s.sink.startLine])).toEqual([['Dao.get', 1, 6]]);
  });

  it('uses the innermost function that has a parameter of that name', () => {
    // `row` belongs to the callback, which has no name to search for: not the method around it.
    expect(summariesOf([match({ line: 6, text: 'row' })], graph)).toEqual([]);
    expect(summariesOf([match({ line: 6, text: 'threshold' })], graph)[0]?.fn.name).toBe('Dao.get');
  });

  it('drops a use that is not a parameter of a known function, and one with no source', () => {
    expect(summariesOf([match({ line: 6, text: 'local' })], graph)).toEqual([]);
    expect(
      summariesOf(
        [
          {
            rule: 'js-ts.nosql.query',
            file: 'dao.js',
            startLine: 6,
            endLine: 6,
            result: {} as OpengrepResult,
          },
        ],
        graph,
      ),
    ).toEqual([]);
  });

  it('reports a parameter once per rule, however many sinks it reaches', () => {
    const twice = [
      match({ line: 6, text: 'threshold' }),
      { ...match({ line: 8, text: 'threshold' }), startLine: 8, endLine: 8 },
    ];
    expect(summariesOf(twice, graph)).toHaveLength(1);
  });
});

describe('FR-TAINT-01: taint across files, what becomes a finding', () => {
  const RULE_ID = 'js-ts.nosql.query';
  const dao = fn('dao.js:3:3', 'Dao.get', ['userId', 'threshold'], 3, 9);
  const other = fn('cache.js:1:1', 'Cache.get', ['k'], 1, 5);
  const handler = fn('route.js:2:2', 'handler', ['req'], 2, 9);
  const summary: Summary = {
    rule: RULE_ID,
    fn: dao,
    index: 1,
    sink: { file: 'dao.js', startLine: 5, endLine: 5 },
  };
  const tag = () => String(callRules([summary], new Map([[RULE_ID, RULE]]))[0]?.id);
  const result = {
    check_id: 'x',
    path: '/v/route.js',
    start: { line: 6 },
    end: { line: 6 },
    extra: {
      message: 'm',
      metadata: { title: 'Query built from request input', cwe: ['CWE-943'] },
    },
  } as unknown as OpengrepResult;
  const match = (file = 'route.js'): Match => ({
    rule: tag(),
    file,
    startLine: 6,
    endLine: 6,
    source: { file, startLine: 5, endLine: 5 },
    sourceText: 'req.query.t',
    result,
  });
  const run = (
    graphCalls: { from: string; to: string }[],
    matches: Match[],
    existing: Finding[] = [],
    functions = [dao, other, handler],
  ) =>
    assemble(
      {
        tool: { binary: '', rules: '' },
        snapshotRoot: '',
        files: ['dao.js', 'route.js', 'cache.js'],
        tempDir: '',
        graph: { functions, calls: graphCalls },
        existing,
        analyzer: 'opengrep@1',
        ruleset: 'r',
        normalize: (file, range) => Promise.resolve(`${file}:${String(range.startLine)}`),
        ownerOf: () => ({ adapterId: 'js-ts', coverageTier: 3 }),
      },
      [summary],
      matches,
    );

  it('reports the sink in the called function, with the source, the call, and the sink as the path', async () => {
    const [finding] = await run([{ from: handler.id, to: dao.id }], [match()]);
    expect(finding?.location).toEqual({ file: 'dao.js', startLine: 5, endLine: 5 });
    expect(
      finding?.path?.map((step) => [step.role, step.location.file, step.location.startLine]),
    ).toEqual([
      ['source', 'route.js', 5],
      ['call', 'route.js', 6],
      ['sink', 'dao.js', 5],
    ]);
    expect(finding?.evidence[0]?.ruleId).toBe(RULE_ID);
  });

  it('needs a call from the function around the call to the summarized function', async () => {
    // The name matches, but the call goes to another function with the same name.
    expect(await run([{ from: handler.id, to: other.id }], [match()])).toEqual([]);
    expect(await run([], [match()])).toEqual([]);
  });

  it('does not report a call inside the file of the function, or a sink already found', async () => {
    const sameFile = { ...handler, id: 'dao.js:20:1', file: 'dao.js', startLine: 20, endLine: 30 };
    expect(
      await run(
        [{ from: sameFile.id, to: dao.id }],
        [{ ...match('dao.js'), startLine: 22, endLine: 22 }],
        [],
        [dao, sameFile],
      ),
    ).toEqual([]);
    const known = { location: { file: 'dao.js', startLine: 5 }, evidence: [{ ruleId: RULE_ID }] };
    expect(await run([{ from: handler.id, to: dao.id }], [match()], [known as Finding])).toEqual(
      [],
    );
  });
});

describe('FR-TAINT-01: taint across files, a function that forwards a parameter', () => {
  const RULE_ID = 'js-ts.nosql.query';
  const store = fn('store.js:3:3', 'Store.find', ['q'], 3, 9);
  const service = fn('service.js:2:2', 'Service.lookup', ['name'], 2, 8);
  const unrelated = fn('other.js:2:2', 'Other.lookup', ['name'], 2, 8);
  const known: Summary[] = [
    { rule: RULE_ID, fn: store, index: 0, sink: { file: 'store.js', startLine: 5, endLine: 5 } },
  ];
  const tag = String(callRules(known, new Map([[RULE_ID, RULE]]))[0]?.id);
  const forwarded = (file: string, line: number, text: string): Match => ({
    rule: tag,
    file,
    startLine: line,
    endLine: line,
    source: { file, startLine: line, endLine: line },
    sourceText: text,
    result: {} as OpengrepResult,
  });
  const graph = (calls: { from: string; to: string }[]): InterfileGraph => ({
    functions: [store, service, unrelated],
    calls,
  });

  it('summarizes the function that passes its parameter on, keeping the original sink', () => {
    const found = forwardedOf(
      [forwarded('service.js', 4, 'name')],
      known,
      graph([{ from: service.id, to: store.id }]),
    );
    expect(found.map((s) => [s.fn.name, s.index, s.sink.file, s.sink.startLine])).toEqual([
      ['Service.lookup', 0, 'store.js', 5],
    ]);
  });

  it('needs the call from that function to the summarized one in the call graph', () => {
    expect(forwardedOf([forwarded('service.js', 4, 'name')], known, graph([]))).toEqual([]);
    // The call is from another function, not the one that has the parameter.
    expect(
      forwardedOf(
        [forwarded('service.js', 4, 'name')],
        known,
        graph([{ from: unrelated.id, to: store.id }]),
      ),
    ).toEqual([]);
  });

  it('does not summarize a function twice, or the summarized function itself', () => {
    const calls = [{ from: service.id, to: store.id }];
    const twice = [forwarded('service.js', 4, 'name'), forwarded('service.js', 6, 'name')];
    expect(forwardedOf(twice, known, graph(calls))).toHaveLength(1);
    expect(forwardedOf([forwarded('store.js', 4, 'q')], known, graph(calls))).toEqual([]);
  });
});
