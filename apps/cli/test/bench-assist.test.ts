import { describe, expect, it } from 'vitest';

import { buildPrompt, parseIssues, score } from '../scripts/bench-assist-lib.ts';

const span = (file: string, startLine: number, endLine = startLine) => ({
  file,
  startLine,
  endLine,
});
const expected = {
  vulnerabilities: [
    { id: 'bug-a', location: span('src/a.ts', 10) },
    { id: 'bug-b', location: span('src/a.ts', 30, 32) },
  ],
  safe: [{ id: 'twin-a', location: span('src/a.ts', 20) }],
};

describe('FR-RPT-01: the assist benchmark compares a model with and without the report', () => {
  it('asks the same question with the same code, and adds only the report in arm B', () => {
    const files = [{ path: 'src/a.ts', content: 'let x = 1;\nlet y = 2;' }];
    const a = buildPrompt(files);
    const b = buildPrompt(files, '# Kawal review: x');
    expect(a).toContain('   1  let x = 1;');
    expect(a).not.toContain('kawal_report');
    expect(b.startsWith(a)).toBe(true);
    expect(b).toContain('<kawal_report>\n# Kawal review: x\n</kawal_report>');
  });

  it('reads the first JSON array in an answer and drops malformed elements', () => {
    const answer =
      'Here you go:\n```json\n[{"file":"src/a.ts","line":11,"problem":"p"},{"file":3},"x",{"file":"b.ts","line":1.5}]\n```';
    expect(parseIssues(answer)).toEqual([{ file: 'src/a.ts', line: 11, problem: 'p' }]);
    expect(parseIssues('no array here')).toEqual([]);
    expect(parseIssues('[not json]')).toEqual([]);
  });

  it('scores found problems, reported look-alikes and other reports', () => {
    const issues = [
      { file: 'src/a.ts', line: 12, problem: '' }, // within 3 lines of bug-a
      { file: 'src/a.ts', line: 20, problem: '' }, // on the correct twin's own line
      { file: 'src/a.ts', line: 90, problem: '' }, // nothing known
      { file: 'src/other.ts', line: 10, problem: '' }, // wrong file
    ];
    expect(score(issues, expected)).toEqual({
      found: ['bug-a'],
      missed: ['bug-b'],
      falseOnSafe: ['twin-a'],
      other: 2,
    });
  });

  it('does not charge a correct report of a real problem to the look-alike beside it', () => {
    const beside = {
      vulnerabilities: [{ id: 'bug', location: span('src/a.ts', 10) }],
      safe: [{ id: 'twin', location: span('src/a.ts', 12) }],
    };
    // Line 12 is within 3 lines of the real problem, so it is a report of that problem.
    expect(score([{ file: 'src/a.ts', line: 12, problem: '' }], beside)).toEqual({
      found: ['bug'],
      missed: [],
      falseOnSafe: [],
      other: 0,
    });
    // A look-alike is reported only by a report that is not about a real problem.
    expect(
      score([{ file: 'src/a.ts', line: 20, problem: '' }], {
        ...beside,
        safe: [{ id: 'twin', location: span('src/a.ts', 20) }],
      }).falseOnSafe,
    ).toEqual(['twin']);
  });

  it('counts a span with room on both sides', () => {
    const issues = [{ file: 'src/a.ts', line: 35, problem: '' }];
    expect(score(issues, expected).found).toEqual(['bug-b']);
    expect(score([{ file: 'src/a.ts', line: 36, problem: '' }], expected).found).toEqual([]);
  });
});
