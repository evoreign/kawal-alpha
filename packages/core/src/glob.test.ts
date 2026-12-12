import { describe, expect, it } from 'vitest';

import { filterPaths, matchesGlob } from './glob.ts';

describe('FR-CFG-01: paths.include and paths.exclude globs', () => {
  it.each<[string, string, boolean]>([
    ['src/a.ts', 'src/a.ts', true],
    ['src/a.ts', 'src/*.ts', true],
    ['src/sub/a.ts', 'src/*.ts', false],
    ['src/sub/a.ts', 'src/**/*.ts', true],
    ['src/a.ts', 'src/**/*.ts', true],
    ['a.ts', '**/*.ts', true],
    ['deep/er/a.ts', '**/*.ts', true],
    ['test/x/y.ts', 'test/**', true],
    ['test', 'test/**', false],
    ['test/x/y.ts', 'test/', true],
    ['testing/x.ts', 'test/', false],
    ['a.ts', '?.ts', true],
    ['ab.ts', '?.ts', false],
    ['a/b', 'a?b', false],
    ['src/a.ts', 'SRC/a.ts', false],
    ['src/a(1).ts', 'src/a(1).ts', true],
    ['src/axts', 'src/a.ts', false],
    ['vendor/x/**y', 'vendor/**y', false],
  ])('%s against %s: %s', (path, glob, expected) => {
    expect(matchesGlob(path, glob)).toBe(expected);
  });

  it('includes, then excludes, then sorts', () => {
    expect(
      filterPaths(
        ['src/b.ts', 'test/a.ts', 'src/a.ts', 'README.md'],
        ['src/**', 'test/**'],
        ['test/**'],
      ),
    ).toEqual(['src/a.ts', 'src/b.ts']);
    expect(filterPaths(['b', 'a'], undefined, undefined)).toEqual(['a', 'b']);
  });
});
