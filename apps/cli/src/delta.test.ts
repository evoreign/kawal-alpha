import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { gitDelta, parseChangedLines, parseRenames } from './delta.ts';

describe('FR-RISK-03: the lines a change touched come from a zero-context patch', () => {
  const patch = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -3 +3 @@ function x() {',
    '-old',
    '+new',
    '@@ -10,0 +11,3 @@',
    '+a',
    '+b',
    '+c',
    '@@ -20,2 +23,0 @@',
    '-gone',
    '-gone',
    'diff --git a/src/b.ts b/src/b.ts',
    'deleted file mode 100644',
    '--- a/src/b.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-x',
    'diff --git a/"q.ts" b/"q.ts"',
    '--- "a/q.ts"',
    '+++ "b/q.ts"',
    '@@ -1 +1 @@',
    '',
  ].join('\n');

  it('reads added, changed, and removed ranges on the new side', () => {
    expect(parseChangedLines(patch).get('src/a.ts')).toEqual([
      [3, 3],
      [11, 13],
      [23, 23],
    ]);
  });

  it('leaves out a deleted file and a file whose name git quoted', () => {
    expect([...parseChangedLines(patch).keys()]).toEqual(['src/a.ts']);
  });
});

describe('I3: the files a change renamed', () => {
  it('reads renames from git name-status output, and not copies or edits', () => {
    const output = Buffer.from(
      [
        'R100',
        'src/old.ts',
        'src/new.ts',
        'M',
        'src/a.ts',
        'C75',
        'src/x.ts',
        'src/y.ts',
        'D',
        'gone.ts',
        '',
      ].join('\0'),
    );
    expect(parseRenames(output)).toEqual([{ from: 'src/old.ts', to: 'src/new.ts' }]);
  });

  // It runs git several times; under a full parallel test run that can take more than the default 5 s.
  it('finds a rename in a real repository, while the change still lists both paths', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kawal-rename-'));
    try {
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 't@example.com');
      git('config', 'user.name', 't');
      await mkdir(path.join(root, 'src'), { recursive: true });
      await writeFile(path.join(root, 'src', 'old.ts'), 'export const key = 1;\n'.repeat(20));
      git('add', '-A');
      git('commit', '-q', '-m', 'base');
      git('checkout', '-q', '-b', 'feature');
      git('mv', 'src/old.ts', 'src/new.ts');
      git('commit', '-q', '-am', 'rename');
      const delta = await gitDelta(root, 'main');
      expect(delta.renames).toEqual([{ from: 'src/old.ts', to: 'src/new.ts' }]);
      expect(delta.changed).toEqual(['src/new.ts', 'src/old.ts']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
