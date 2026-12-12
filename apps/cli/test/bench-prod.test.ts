import { describe, expect, it } from 'vitest';

import { classify } from '../scripts/bench-prod-lib.ts';
import type { AnswerKey } from '../scripts/bench-prod-lib.ts';

const span = (file: string, startLine: number, endLine = startLine) => ({
  file,
  startLine,
  endLine,
});
const key: AnswerKey = {
  vulnerabilities: [
    {
      id: 'cap',
      introducedBy: 'feature/x',
      location: span('src/pricing.ts', 66, 69),
      alternates: [{ ...span('src/tax.ts', 10), reason: 'where the negative amount lands' }],
    },
    {
      id: 'taint',
      introducedBy: 'feature/x',
      location: span('src/db.ts', 94),
      source: span('src/route.ts', 29),
    },
    { id: 'old', introducedBy: 'base', location: span('src/old.ts', 5) },
    { id: 'other-branch', introducedBy: 'feature/y', location: span('src/y.ts', 5) },
  ],
  safe: [{ id: 'twin', location: span('src/db.ts', 130) }],
};

describe('FR-AI-11: the production-path bench scores items against the answer key', () => {
  it('accepts the same file within 3 lines, and an alternate anchor in another file', () => {
    expect(classify({ file: 'src/pricing.ts', line: 72 }, key, 'feature/x')).toEqual({
      kind: 'problem',
      id: 'cap',
    });
    expect(classify({ file: 'src/pricing.ts', line: 73 }, key, 'feature/x').kind).toBe(
      'unlabelled',
    );
    expect(classify({ file: 'src/tax.ts', line: 12 }, key, 'feature/x')).toEqual({
      kind: 'problem',
      id: 'cap',
    });
  });

  it('accepts the source of a taint problem', () => {
    expect(classify({ file: 'src/route.ts', line: 29 }, key, 'feature/x')).toEqual({
      kind: 'problem',
      id: 'taint',
    });
  });

  it('keeps a problem of main apart, and a problem of another branch is not this one', () => {
    expect(classify({ file: 'src/old.ts', line: 5 }, key, 'feature/x').kind).toBe('preexisting');
    expect(classify({ file: 'src/y.ts', line: 5 }, key, 'feature/x').kind).toBe('preexisting');
  });

  it('counts a look-alike only for a report on its own line', () => {
    expect(classify({ file: 'src/db.ts', line: 130 }, key, 'feature/x')).toEqual({
      kind: 'lookalike',
      id: 'twin',
    });
    expect(classify({ file: 'src/db.ts', line: 133 }, key, 'feature/x').kind).toBe('unlabelled');
  });
});
