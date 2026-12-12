import { describe, expect, it } from 'vitest';

import { isRepoPath } from './paths.ts';
import { validateAdapterResult } from './schema-validation.ts';

const CASES: [string, boolean][] = [
  ['src/a.ts', true],
  ['a', true],
  ['.github/workflows/ci.yml', true],
  ['src/..hidden/a.ts', true],
  ['', false],
  ['/src/a.ts', false],
  ['src/', false],
  ['src//a.ts', false],
  ['./src/a.ts', false],
  ['src/./a.ts', false],
  ['src/../a.ts', false],
  ['..', false],
  ['C:/src/a.ts', false],
  ['src\\a.ts', false],
];

describe('FR-LANG-02: repository paths have exactly one spelling', () => {
  it.each(CASES)('isRepoPath(%j) is %s', (path, expected) => {
    expect(isRepoPath(path)).toBe(expected);
  });

  it.each(CASES)('the schema RepoPath agrees on %j', (path, expected) => {
    expect(validateAdapterResult('detect', { files: [path], ecosystems: [] }).ok).toBe(expected);
  });
});
