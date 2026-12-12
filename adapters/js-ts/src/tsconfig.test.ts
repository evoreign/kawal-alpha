import { beforeAll, describe, expect, it } from 'vitest';

import type { LanguageAdapter, RepoReader, StructureCache } from '@kawal/adapter-sdk';

import { createJsTsAdapter } from './adapter.ts';
import { buildCallGraph } from './call-graph.ts';
import { createJsTsParsers } from './parsers.ts';
import type { JsTsParsers } from './parsers.ts';
import { describeTsconfig, stripJsonc } from './tsconfig.ts';
import type { TsconfigInfo } from './tsconfig.ts';

let parsers: JsTsParsers;
let adapter: LanguageAdapter;
beforeAll(async () => {
  parsers = await createJsTsParsers();
  adapter = await createJsTsAdapter();
});

const json = (value: object) => JSON.stringify(value);

/** A graph of `files`; entries named like a tsconfig are read as tsconfigs. */
function graphOf(files: Record<string, string>) {
  const sources = new Map<string, string>();
  const configs: TsconfigInfo[] = [];
  for (const [file, text] of Object.entries(files)) {
    if (file.endsWith('.json') && !file.endsWith('package.json')) {
      const info = describeTsconfig(file, text);
      if (info !== undefined) {
        configs.push(info);
      }
    } else {
      sources.set(file, text);
    }
  }
  return buildCallGraph(parsers, sources, [], [], [], configs);
}

function edges(graph: ReturnType<typeof graphOf>): string[] {
  const names = new Map(graph.functions.map((f) => [f.id, f.name]));
  return graph.calls.map((c) => `${names.get(c.from)} -> ${names.get(c.to)}`).toSorted();
}

const caller = (spec: string, name = 'db') =>
  `import { ${name} } from '${spec}';\nexport function run() { ${name}(); }`;
const callee = (name = 'db') => `export function ${name}() {}`;

describe('FR-REACH-01: tsconfig paths and baseUrl resolve aliased imports', () => {
  it('follows `@/lib/db` to `src/lib/db.ts` and `@libs/core/x` to `libs/core/src/x.ts`', () => {
    const graph = graphOf({
      'tsconfig.json': json({
        compilerOptions: { paths: { '@/*': ['./src/*'], '@libs/core/*': ['./libs/core/src/*'] } },
      }),
      'src/lib/db.ts': callee('db'),
      'libs/core/src/x.ts': callee('x'),
      'src/a.ts': caller('@/lib/db'),
      'src/b.ts': caller('@libs/core/x', 'x'),
    });
    expect(edges(graph)).toEqual(['run -> db', 'run -> x']);
  });

  it('maps targets through extensions, `index` and `.js` to `.ts`', () => {
    const graph = graphOf({
      'tsconfig.json': json({ compilerOptions: { paths: { '~/*': ['src/*'] } } }),
      'src/lib/index.ts': callee('db'),
      'src/util.ts': callee('u'),
      'src/a.ts': caller('~/lib'),
      'src/b.ts': caller('~/util.js', 'u'),
    });
    expect(edges(graph)).toEqual(['run -> db', 'run -> u']);
  });

  it('uses baseUrl for non-relative specifiers, and paths are relative to it', () => {
    const graph = graphOf({
      'tsconfig.json': json({ compilerOptions: { baseUrl: 'src', paths: { '@db': ['lib/db'] } } }),
      'src/lib/db.ts': callee('db'),
      'src/other/o.ts': callee('o'),
      'src/a.ts': caller('@db'),
      'src/b.ts': caller('other/o', 'o'),
    });
    expect(edges(graph)).toEqual(['run -> db', 'run -> o']);
  });

  it('an exact key beats a pattern, the longest prefix beats a shorter one, targets go in order', () => {
    const graph = graphOf({
      'tsconfig.json': json({
        compilerOptions: {
          paths: {
            '@/*': ['src/short/*'],
            '@/lib/*': ['src/long/*'],
            '@/lib/db': ['src/exact/db'],
            '@/multi/*': ['src/missing/*', 'src/second/*'],
          },
        },
      }),
      'src/short/other.ts': callee('other'),
      'src/long/thing.ts': callee('thing'),
      'src/exact/db.ts': callee('exactDb'),
      'src/long/db.ts': callee('longDb'),
      'src/second/m.ts': callee('m'),
      'src/a.ts': caller('@/other', 'other'),
      'src/b.ts': caller('@/lib/thing', 'thing'),
      'src/c.ts': caller('@/lib/db', 'exactDb'),
      'src/d.ts': caller('@/multi/m', 'm'),
    });
    expect(edges(graph)).toEqual(['run -> exactDb', 'run -> m', 'run -> other', 'run -> thing']);
  });

  it('the nearest tsconfig wins, and files outside its folder do not use it', () => {
    const graph = graphOf({
      'tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['root/*'] } } }),
      'root/x.ts': callee('rootX'),
      'app/tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['lib/*'] } } }),
      'app/lib/x.ts': callee('appX'),
      'app/a.ts': caller('@/x', 'appX'),
      'other/b.ts': caller('@/x', 'rootX'),
      // A tsconfig without aliases still stops the walk upward, as for the compiler.
      'bare/tsconfig.json': json({ compilerOptions: { strict: true } }),
      'bare/c.ts': caller('@/x', 'rootX'),
    });
    expect(edges(graph)).toEqual(['run -> appX', 'run -> rootX']);
  });

  it('follows a relative `extends`, with the base folder of the file that defines `paths`', () => {
    const graph = graphOf({
      'tsconfig.base.json': json({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
      'tsconfig.json': json({ extends: './tsconfig.base' }),
      'src/lib/db.ts': callee('db'),
      'src/a.ts': caller('@/lib/db'),
      'apps/web/tsconfig.json': json({ extends: '../../tsconfig.base.json' }),
      'apps/web/a.ts': caller('@/lib/db'),
    });
    // `./src/*` is relative to the base file, so the nested app resolves the root's src too.
    expect(edges(graph)).toEqual(['run -> db', 'run -> db']);
  });

  it('an `extends` into a package (not a relative path) is not followed', () => {
    const graph = graphOf({
      'tsconfig.json': json({ extends: '@acme/tsconfig/base.json' }),
      'src/lib/db.ts': callee('db'),
      'src/a.ts': caller('@/lib/db'),
    });
    expect(edges(graph)).toEqual([]);
  });

  it('parses comments and trailing commas', () => {
    const text = `// root config
    {
      /* aliases */
      "compilerOptions": {
        "paths": { "@/*": ["./src/*",], }, // trailing
        "note": "// not a comment, nor /* this */",
      },
    }`;
    const parsed = JSON.parse(stripJsonc(text)) as { compilerOptions: { note: string } };
    expect(parsed.compilerOptions.note).toBe('// not a comment, nor /* this */');
    const graph = graphOf({
      'tsconfig.json': text,
      'src/lib/db.ts': callee('db'),
      'src/a.ts': caller('@/lib/db'),
    });
    expect(edges(graph)).toEqual(['run -> db']);
  });

  it('terminates on an `extends` cycle and on a very long chain', () => {
    const cycle = graphOf({
      'a/tsconfig.json': json({ extends: '../b/tsconfig.json' }),
      'b/tsconfig.json': json({ extends: '../a/tsconfig.json' }),
      'self/tsconfig.json': json({ extends: './tsconfig.json' }),
      'a/x.ts': caller('@/y'),
    });
    expect(edges(cycle)).toEqual([]);
    const files: Record<string, string> = {
      'c0/tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['src/*'] } } }),
      'c0/src/y.ts': callee('db'),
      'a.ts': caller('@/y'),
    };
    for (let i = 1; i < 9; i += 1) {
      files[`c${i}/tsconfig.json`] = json({ extends: `../c${i - 1}/tsconfig.json` });
    }
    files['tsconfig.json'] = json({ extends: './c8/tsconfig.json' });
    // Nine hops are more than the five followed: the alias is not found, and nothing hangs.
    expect(edges(graphOf(files))).toEqual([]);
    files['tsconfig.json'] = json({ extends: './c3/tsconfig.json' });
    expect(edges(graphOf(files))).toEqual(['run -> db']);
  });

  it('an alias with no matching file gives no edge, and package resolution still applies', () => {
    const files = {
      'package.json': json({ workspaces: ['packages/*'] }),
      'packages/core/package.json': json({ name: '@shop/core', main: 'src/index.ts' }),
      'packages/core/src/index.ts': callee('price'),
      'packages/api/package.json': json({ name: '@shop/api', dependencies: { '@shop/core': '1' } }),
      'packages/api/tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
      'packages/api/src/a.ts': caller('@/missing'),
      'packages/api/src/b.ts': caller('@shop/core', 'price'),
    };
    const sources = new Map<string, string>();
    const packages: ReturnType<typeof describePackageFor>[] = [];
    const configs: TsconfigInfo[] = [];
    for (const [file, text] of Object.entries(files)) {
      if (file.endsWith('package.json')) {
        packages.push(describePackageFor(file, text));
      } else if (file.endsWith('tsconfig.json')) {
        const info = describeTsconfig(file, text);
        if (info !== undefined) {
          configs.push(info);
        }
      } else {
        sources.set(file, text);
      }
    }
    const graph = buildCallGraph(
      parsers,
      sources,
      [],
      packages.filter((p) => p !== undefined),
      [],
      configs,
    );
    expect(edges(graph)).toEqual(['run -> price']);
  });

  it('is deterministic whatever the order the files arrive in', () => {
    const files: Record<string, string> = {
      'tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['src/*'] } } }),
      'src/lib/db.ts': callee('db'),
      'src/a.ts': caller('@/lib/db'),
    };
    const forward = graphOf(files);
    const reversed = graphOf(Object.fromEntries(Object.entries(files).reverse()));
    expect(reversed).toEqual(forward);
    expect(graphOf(files)).toEqual(forward);
  });
});

import { describePackage } from './workspace.ts';
function describePackageFor(file: string, text: string) {
  return describePackage(file, text);
}

describe('FR-REACH-01: the tsconfig audit fixes', () => {
  it('1: an alias target gets no output-folder remap (`lib/*` is not `src/*`)', () => {
    const graph = graphOf({
      'tsconfig.json': json({ compilerOptions: { paths: { '@lib/*': ['lib/*'] } } }),
      'src/foo.ts': callee('foo'),
      'a.ts': caller('@lib/foo', 'foo'),
    });
    expect(edges(graph)).toEqual([]);
    const literal = graphOf({
      'tsconfig.json': json({ compilerOptions: { paths: { '@lib/*': ['lib/*'] } } }),
      'lib/foo.ts': callee('foo'),
      'a.ts': caller('@lib/foo', 'foo'),
    });
    expect(edges(literal)).toEqual(['run -> foo']);
  });

  it('2: tsconfig.json governs a folder, else jsconfig.json; tsconfig.*.json is only an extends target', () => {
    const paths = (to: string) => json({ compilerOptions: { paths: { '@/*': [to] } } });
    const onlyOther = graphOf({
      'tsconfig.app.json': paths('src/*'),
      'src/x.ts': callee('x'),
      'a.ts': caller('@/x', 'x'),
    });
    expect(edges(onlyOther)).toEqual([]);
    const both = graphOf({
      'tsconfig.json': json({ compilerOptions: { strict: true } }),
      'tsconfig.app.json': paths('src/*'),
      'src/x.ts': callee('x'),
      'a.ts': caller('@/x', 'x'),
    });
    expect(edges(both)).toEqual([]);
    const js = graphOf({
      'jsconfig.json': paths('src/*'),
      'src/x.ts': callee('x'),
      'a.ts': caller('@/x', 'x'),
    });
    expect(edges(js)).toEqual(['run -> x']);
    const extended = graphOf({
      'tsconfig.json': json({ extends: './tsconfig.app.json' }),
      'tsconfig.app.json': paths('src/*'),
      'src/x.ts': callee('x'),
      'a.ts': caller('@/x', 'x'),
    });
    expect(edges(extended)).toEqual(['run -> x']);
  });

  it('3: absolute targets, baseUrl and extends are never followed', () => {
    const files = (config: object) => ({
      'tsconfig.json': json(config),
      'src/x.ts': callee('x'),
      'a.ts': caller('@/x', 'x'),
    });
    for (const target of ['/src/*', 'C:/src/*', 'C:\\src\\*']) {
      expect(edges(graphOf(files({ compilerOptions: { paths: { '@/*': [target] } } })))).toEqual(
        [],
      );
    }
    expect(
      edges(graphOf(files({ compilerOptions: { baseUrl: '/', paths: { '@/*': ['src/*'] } } }))),
    ).toEqual(['run -> x']);
    expect(
      describeTsconfig('tsconfig.json', json({ compilerOptions: { baseUrl: '/' } }))?.baseUrl,
    ).toBeUndefined();
    expect(describeTsconfig('tsconfig.json', json({ extends: '/etc/base.json' }))?.extends).toEqual(
      [],
    );
  });

  it('4: over the config cap no alias resolves at all (fail closed)', () => {
    const files: Record<string, string> = {
      'tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['src/*'] } } }),
      'src/x.ts': callee('x'),
      'a.ts': caller('@/x', 'x'),
    };
    expect(edges(graphOf(files))).toEqual(['run -> x']);
    for (let i = 0; i < 500; i += 1) {
      files[`pkg${i}/tsconfig.json`] = json({});
    }
    expect(edges(graphOf(files))).toEqual([]);
  });

  it('5: a wide extends graph resolves fast', () => {
    const files: Record<string, string> = {
      'tsconfig.json': json({ extends: ['./l0/tsconfig.json', './l0b/tsconfig.json'] }),
      'l0b/src/x.ts': callee('x'),
      'a.ts': caller('@/x', 'x'),
    };
    // Four layers of 100 files, each extending every file of the layer below: 100^4 paths.
    const layer = (n: number, i: number) => `l${n}_${i}/tsconfig.json`;
    for (let n = 0; n < 4; n += 1) {
      for (let i = 0; i < 100; i += 1) {
        files[layer(n, i)] = json({
          extends: n === 0 ? [] : [0, 1, 2, 3].map((k) => `../${layer(n - 1, (i + k) % 100)}`),
        });
      }
    }
    files['l0/tsconfig.json'] = json({ extends: '../l3_0/tsconfig.json' });
    files['l0b/tsconfig.json'] = json({
      compilerOptions: { paths: { '@/*': ['src/*'] } },
    });
    const started = performance.now();
    expect(edges(graphOf(files))).toEqual(['run -> x']);
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it('6: the adapter reads an extends target whatever its name, and a folder target', async () => {
    const files = new Map([
      ['tsconfig.json', json({ extends: './config/base.json' })],
      ['config/base.json', json({ compilerOptions: { paths: { '@/*': ['../src/*'] } } })],
      ['web/tsconfig.json', json({ extends: '../config' })],
      ['config/tsconfig.json', json({ compilerOptions: { paths: { '~/*': ['../src/*'] } } })],
      ['src/x.ts', callee('x')],
      ['a.ts', caller('@/x', 'x')],
      ['web/b.ts', caller('~/x', 'x')],
    ]);
    const repo: RepoReader = {
      files: [...files.keys()].toSorted(),
      readText: (file) => Promise.resolve(files.get(file) ?? ''),
    };
    const graph = await adapter.callGraph?.build(repo, []);
    expect(graph?.calls).toHaveLength(2);
  });

  it('7: backslashes in targets, baseUrl and extends are slashes', () => {
    const graph = graphOf({
      'tsconfig.base.json': json({
        compilerOptions: { baseUrl: '.\\src', paths: { '@u/*': ['util\\*'] } },
      }),
      'tsconfig.json': json({ extends: '.\\tsconfig.base.json' }),
      'src/util/x.ts': callee('x'),
      'a.ts': caller('@u/x', 'x'),
    });
    expect(edges(graph)).toEqual(['run -> x']);
  });
});

describe('FR-REACH-01: the tsconfig review fixes', () => {
  const adapterGraph = async (files: Map<string, string>) =>
    (
      await adapter.callGraph?.build(
        {
          files: [...files.keys()].toSorted(),
          readText: (file) => Promise.resolve(files.get(file) ?? ''),
        },
        [],
      )
    )?.calls;
  const paths = json({ compilerOptions: { paths: { '@/*': ['src/*'] } } });

  it('a tsconfig.*.json never governs a folder through the adapter, only as an extends target', async () => {
    const base = [
      ['src/x.ts', callee('x')],
      ['a.ts', caller('@/x', 'x')],
    ] as const;
    expect(await adapterGraph(new Map([['tsconfig.app.json', paths], ...base]))).toEqual([]);
    expect(
      await adapterGraph(
        new Map([
          ['tsconfig.json', json({ extends: './tsconfig.app.json' })],
          ['tsconfig.app.json', paths],
          ...base,
        ]),
      ),
    ).toHaveLength(1);
  });

  it('over the config cap no alias resolves, even when many of the files do not parse', async () => {
    const files = new Map([
      ['tsconfig.json', paths],
      ['src/x.ts', callee('x')],
      ['a.ts', caller('@/x', 'x')],
    ]);
    for (let i = 0; i < 499; i += 1) {
      files.set(`p${i}/tsconfig.json`, '{ not json');
    }
    expect(await adapterGraph(files)).toHaveLength(1);
    files.set('q/tsconfig.json', '{ not json');
    expect(await adapterGraph(files)).toEqual([]);
  });

  it('an alias target that exists but was not described does not fall through to another', () => {
    const big = `export function x() {}
// ${'x'.repeat(1_100_000)}`;
    const graph = graphOf({
      'tsconfig.json': json({ compilerOptions: { paths: { '@/*': ['big/*', 'small/*'] } } }),
      'big/x.ts': big,
      'small/x.ts': callee('x'),
      'a.ts': caller('@/x', 'x'),
    });
    expect(edges(graph)).toEqual([]);
  });

  it('an oversized or unparsable governing config still governs its folder, with no aliases', () => {
    const outer = json({ compilerOptions: { paths: { '@/*': ['src/*'] } } });
    for (const bad of ['{ not json', '[]', `{"pad": "${'x'.repeat(300_000)}"}`]) {
      const graph = graphOf({
        'tsconfig.json': outer,
        'src/lib/db.ts': callee('db'),
        'a.ts': caller('@/lib/db'),
        'app/tsconfig.json': bad,
        'app/b.ts': caller('@/lib/db'),
      });
      expect(edges(graph)).toEqual(['run -> db']);
    }
  });

  it('a config with more patterns than the cap gives no aliases, nor to what extends it', () => {
    const many: Record<string, string[]> = { '@/*': ['wrong/*'] };
    for (let i = 0; i < 200; i += 1) {
      many[`@p${i}/*`] = ['src/*'];
    }
    many['@/lib/*'] = ['src/lib/*'];
    const files = {
      'tsconfig.json': json({ compilerOptions: { paths: many } }),
      'wrong/lib/db.ts': callee('wrong'),
      'src/lib/db.ts': callee('db'),
      'a.ts': caller('@/lib/db'),
      'child/tsconfig.json': json({ extends: '../tsconfig.json' }),
      'child/b.ts': caller('@/lib/db'),
    };
    expect(edges(graphOf(files))).toEqual([]);
  });
});

describe('FR-REACH-01: a hostile tsconfig stays bounded', () => {
  it('drops over-long patterns and targets, caps the number of patterns, ignores a huge file', () => {
    const paths: Record<string, string[]> = {};
    for (let i = 0; i < 5_000; i += 1) {
      paths[`@p${i}/*`] = ['src/*'];
    }
    paths[`${'a'.repeat(10_000)}/*`] = ['src/*'];
    paths['@long/*'] = ['x'.repeat(10_000)];
    paths['@many/*/*'] = ['src/*'];
    const info = describeTsconfig('tsconfig.json', json({ compilerOptions: { paths } }));
    // Over a bound, a config gives no aliases at all rather than a truncated list.
    expect(info?.unusable).toBe(true);
    expect(info?.paths).toBeUndefined();
    const huge = `{"compilerOptions": {"paths": {"@/*": ["src/*"]}}, "pad": "${'x'.repeat(300_000)}"}`;
    expect(describeTsconfig('tsconfig.json', huge)?.unusable).toBe(true);
  });

  it('resolves against many patterns and a long specifier quickly, without a regular expression', () => {
    const paths: Record<string, string[]> = {};
    for (let i = 0; i < 200; i += 1) {
      paths[`@p${i}/*${'*'.repeat(0)}`] = ['src/*'];
    }
    const files: Record<string, string> = {
      'tsconfig.json': json({ compilerOptions: { paths } }),
      'src/a.ts': caller(`@p1/${'a/'.repeat(400)}z`),
      'src/b.ts': caller(`@p1/${'a'.repeat(5_000)}`),
    };
    const started = performance.now();
    expect(edges(graphOf(files))).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1_000);
    const nested = `${'['.repeat(50_000)}${']'.repeat(50_000)}`;
    const t2 = performance.now();
    describeTsconfig('tsconfig.json', `{"compilerOptions": ${nested}}`);
    expect(performance.now() - t2).toBeLessThan(1_000);
  });
});

describe('FR-REACH-01: the adapter reads tsconfig as data and caches it by content', () => {
  function memoryCache(): StructureCache {
    const entries = new Map<string, string>();
    return {
      get: (key) => Promise.resolve(entries.get(key)),
      put: (key, text) => {
        entries.set(key, text);
        return Promise.resolve();
      },
      note: () => undefined,
    };
  }
  const reader = (files: Map<string, string>, cache?: StructureCache): RepoReader => ({
    files: [...files.keys()].toSorted(),
    readText: (file) => Promise.resolve(files.get(file) ?? ''),
    ...(cache === undefined ? {} : { structureCache: cache }),
  });
  const calls = async (repo: RepoReader) => (await adapter.callGraph?.build(repo, []))?.calls;

  it('a warm cache equals a cold one after editing only the tsconfig', async () => {
    const files = new Map([
      ['tsconfig.json', json({ compilerOptions: { paths: { '@/*': ['src/*'] } } })],
      ['src/lib/db.ts', callee('db')],
      ['src/a.ts', caller('@/lib/db')],
    ]);
    const cache = memoryCache();
    const cold = await calls(reader(files, cache));
    expect(cold).toHaveLength(1);
    expect(await calls(reader(files, cache))).toEqual(cold);
    // Only the tsconfig changes: the source files are cached, yet the alias no longer leads anywhere.
    const edited = new Map(files).set(
      'tsconfig.json',
      json({ compilerOptions: { paths: { '@/*': ['elsewhere/*'] } } }),
    );
    expect(await calls(reader(edited, cache))).toEqual([]);
    expect(await calls(reader(edited))).toEqual([]);
    // And back: the warm result equals the cold one again.
    expect(await calls(reader(files, cache))).toEqual(cold);
    expect(await calls(reader(files))).toEqual(cold);
  });

  it('lists tsconfig.json, tsconfig.*.json and jsconfig.json among the files it owns', async () => {
    const detected = await adapter.detect({
      files: [
        'tsconfig.json',
        'tsconfig.build.json',
        'jsconfig.json',
        'notes.json',
        'a/tsconfig.x',
      ],
    });
    expect(detected.files).toEqual(['jsconfig.json', 'tsconfig.build.json', 'tsconfig.json']);
  });
});
