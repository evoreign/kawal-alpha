import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import type { LanguageAdapter, RepoReader, StructureCache } from '@kawal/adapter-sdk';

import { createJsTsAdapter } from './adapter.ts';

let adapter: LanguageAdapter;
beforeAll(async () => {
  adapter = await createJsTsAdapter();
});

const FIXTURE = path.resolve(import.meta.dirname, '../../../fixtures/js-ts/express-interfile');

function sources(): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'node_modules') {
        walk(full);
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.js')) {
        found.set(
          path.relative(FIXTURE, full).split(path.sep).join('/'),
          readFileSync(full, 'utf8'),
        );
      }
    }
  };
  walk(FIXTURE);
  return found;
}

function memoryCache() {
  const entries = new Map<string, string>();
  const outcomes = new Map<string, string[]>();
  const cache: StructureCache = {
    get: (key) => Promise.resolve(entries.get(key)),
    put: (key, text) => {
      entries.set(key, text);
      return Promise.resolve();
    },
    note: (file, outcome) => {
      outcomes.set(file, [...(outcomes.get(file) ?? []), outcome]);
    },
  };
  return { cache, outcomes, entries };
}

function reader(files: Map<string, string>, cache?: StructureCache): RepoReader {
  return {
    files: [...files.keys()].toSorted(),
    readText: (file) => Promise.resolve(files.get(file) ?? ''),
    ...(cache === undefined ? {} : { structureCache: cache }),
  };
}

async function structureOf(repo: RepoReader) {
  const routes = (await adapter.frameworks?.routes(repo)) ?? [];
  const graph = await adapter.callGraph?.build(repo, routes);
  return { routes, graph };
}

describe('J1a: the js-ts adapter caches each file and gets the same structure', () => {
  it('a cached entry equals a fresh parse, for routes and the call graph', async () => {
    const files = sources();
    expect(files.size).toBeGreaterThan(2);
    const fresh = await structureOf(reader(files));
    const { cache, outcomes } = memoryCache();
    const cold = await structureOf(reader(files, cache));
    const warm = await structureOf(reader(files, cache));
    expect(cold).toEqual(fresh);
    expect(warm).toEqual(fresh);
    expect(fresh.graph?.functions.length).toBeGreaterThan(0);
    // Every file was parsed in the cold run and none in the warm one.
    for (const notes of outcomes.values()) {
      expect(notes.filter((n) => n === 'parsed').length).toBe(
        notes.filter((n) => n === 'cached').length,
      );
      expect(notes.slice(0, notes.length / 2).every((n) => n === 'parsed')).toBe(true);
    }
  });

  it('a changed file misses the cache and the others still hit', async () => {
    const files = sources();
    const { cache, outcomes } = memoryCache();
    await structureOf(reader(files, cache));
    outcomes.clear();
    const [changed] = [...files.keys()]
      .filter((f) => files.get(f)?.includes('function'))
      .toSorted();
    expect(changed).toBeDefined();
    const edited = new Map(files).set(
      changed ?? '',
      `${files.get(changed ?? '') ?? ''}\nexport function added() { return 1; }\n`,
    );
    const after = await structureOf(reader(edited, cache));
    expect(after).toEqual(await structureOf(reader(edited)));
    expect(outcomes.get(changed ?? '')?.includes('parsed')).toBe(true);
    const others = [...outcomes].filter(([file]) => file !== changed);
    expect(others.length).toBeGreaterThan(0);
    for (const [, notes] of others) {
      expect(notes.every((n) => n === 'cached')).toBe(true);
    }
  });

  it('a new file that an import now resolves to changes the importer, not stale cache', async () => {
    const files = new Map([
      ['a.ts', "import { helper } from './b';\nexport function run() { return helper(); }\n"],
    ]);
    const { cache } = memoryCache();
    const alone = await structureOf(reader(files, cache));
    expect(alone.graph?.calls).toEqual([]);
    files.set('b.ts', 'export function helper() { return 1; }\n');
    const both = await structureOf(reader(files, cache));
    expect(both).toEqual(await structureOf(reader(files)));
    expect(both.graph?.calls.length).toBe(1);
  });
});

describe('FR-REACH-01: barrels, packages and declared types with the structure cache', () => {
  const monorepo = () =>
    new Map([
      ['package.json', JSON.stringify({ workspaces: ['packages/*'] })],
      ['packages/core/package.json', JSON.stringify({ name: '@shop/core', main: 'dist/index.js' })],
      [
        'packages/core/src/index.ts',
        "export * from './orders';\nexport function createCore() { return { orders: new OrderService() }; }\nexport type Core = ReturnType<typeof createCore>;\nimport { OrderService } from './orders';",
      ],
      ['packages/core/src/orders.ts', 'export class OrderService { find() {} }'],
      [
        'packages/api/package.json',
        JSON.stringify({ name: '@shop/api', dependencies: { '@shop/core': '1' } }),
      ],
      [
        'packages/api/src/route.ts',
        "import type { Core } from '@shop/core';\nimport { OrderService } from '@shop/core';\nexport function route(core: Core, s: OrderService) { core.orders.find(); s.find(); }",
      ],
    ]);

  it('a cached run equals a fresh one, and a changed package.json still changes the link', async () => {
    const files = monorepo();
    const fresh = await structureOf(reader(files));
    expect(fresh.graph?.calls.length).toBe(1);
    const { cache } = memoryCache();
    expect(await structureOf(reader(files, cache))).toEqual(fresh);
    expect(await structureOf(reader(files, cache))).toEqual(fresh);
    // The source files are unchanged (all cached), but the package no longer has that name.
    const renamed = new Map(files).set(
      'packages/core/package.json',
      JSON.stringify({ name: '@shop/other', main: 'dist/index.js' }),
    );
    const after = await structureOf(reader(renamed, cache));
    expect(after).toEqual(await structureOf(reader(renamed)));
    expect(after.graph?.calls).toEqual([]);
  });
});

describe('FR-REACH-01: the adapter reads workspace declarations as data', () => {
  it('uses pnpm-workspace.yaml, and ignores a package.json under node_modules', async () => {
    const files = new Map([
      ['pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n"],
      ['packages/core/package.json', JSON.stringify({ name: '@shop/core' })],
      ['packages/core/src/index.ts', 'export function price() {}'],
      [
        'packages/api/package.json',
        JSON.stringify({ name: '@shop/api', dependencies: { '@shop/core': '1' } }),
      ],
      ['packages/api/node_modules/@shop/core/package.json', JSON.stringify({ name: '@shop/core' })],
      [
        'packages/api/src/a.ts',
        "import { price } from '@shop/core';\nexport function a() { price(); }",
      ],
    ]);
    const graph = (await structureOf(reader(files))).graph;
    expect(graph?.calls).toHaveLength(1);
    const withoutDeclaration = new Map(files);
    withoutDeclaration.delete('pnpm-workspace.yaml');
    expect((await structureOf(reader(withoutDeclaration))).graph?.calls).toEqual([]);
  });
});
