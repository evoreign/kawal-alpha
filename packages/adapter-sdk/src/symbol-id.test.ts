import { describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { formatSymbolId, parseSymbolId } from './symbol-id.ts';
import type { SymbolIdParts } from './symbol-id.ts';

describe('FR-LANG-02: canonical symbol IDs', () => {
  it.each([
    'npm:lodash@4.17.20/lodash.js#merge',
    'npm:@nestjs/core@10.3.0/router/router-explorer.js#RouterExplorer.explore',
    'maven:com.fasterxml.jackson.core:jackson-databind@2.9.8/com/fasterxml/jackson/databind/ObjectMapper#readValue',
    'pypi:pyyaml@5.3/yaml/__init__.py#load',
    'go:golang.org/x/net@0.7.0/html#Parse',
    'npm:x@1.0.0/node_modules/@types/y/index.d.ts#Y',
    'app:src/routes/user.ts#UserController.getById',
    'app:src/a.ts#Counter.#count',
    'app:src/my file.ts#main',
  ])('round-trips %s', (id) => {
    const parsed = parseSymbolId(id);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && formatSymbolId(parsed.value)).toBe(id);
  });

  it('splits a dependency ID into its parts', () => {
    expect(parseSymbolId('npm:@scope/pkg@1.2.3/lib/a.js#f')).toEqual({
      ok: true,
      value: {
        kind: 'dependency',
        ecosystem: 'npm',
        packageName: '@scope/pkg',
        version: '1.2.3',
        modulePath: 'lib/a.js',
        qualifiedName: 'f',
      },
    });
  });

  it.each([
    ['no qualified name', 'npm:lodash@4.17.20/lodash.js'],
    ['an empty qualified name', 'app:src/a.ts#'],
    ['no ecosystem', 'lodash@4.17.20/lodash.js#merge'],
    ['an uppercase ecosystem', 'Maven:g:a@1/A#b'],
    ['no version', 'npm:lodash/lodash.js#merge'],
    ['no module path', 'npm:lodash@4.17.20#merge'],
    ['a module path escaping the package', 'npm:lodash@4.17.20/../x.js#merge'],
    ['an app path with a dot segment', 'app:./src/a.ts#f'],
    ['an absolute app path', 'app:/src/a.ts#f'],
    ['a Windows app path', 'app:src\\a.ts#f'],
    ['a control character', 'app:src/a.ts#f\n'],
  ])('rejects %s', (_label, id) => {
    expect(parseSymbolId(id).ok).toBe(false);
  });

  it.each<[string, SymbolIdParts]>([
    [
      'the reserved ecosystem "app"',
      {
        kind: 'dependency',
        ecosystem: 'app',
        packageName: 'p',
        version: '1',
        modulePath: 'a.js',
        qualifiedName: 'f',
      },
    ],
    [
      'an "@" inside a package name',
      {
        kind: 'dependency',
        ecosystem: 'npm',
        packageName: 'a@b',
        version: '1',
        modulePath: 'a.js',
        qualifiedName: 'f',
      },
    ],
    [
      'a "/" in a version',
      {
        kind: 'dependency',
        ecosystem: 'npm',
        packageName: 'a',
        version: '1/2',
        modulePath: 'a.js',
        qualifiedName: 'f',
      },
    ],
    ['a "#" in a path', { kind: 'app', path: 'src/#a.ts', qualifiedName: 'f' }],
  ])('refuses to format %s', (_label, parts) => {
    expect(() => formatSymbolId(parts)).toThrow(
      expect.toSatisfy((error: unknown) => isKawalError(error, 'SYMBOL_ID_INVALID')),
    );
  });
});
