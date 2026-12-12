import { describe, expect, it } from 'vitest';

import { PROTOCOL_VERSION, structureOfFile } from '@kawal/adapter-sdk';
import type { LanguageAdapter, Route } from '@kawal/adapter-sdk';
import { DEFAULT_CONFIG } from '@kawal/core';

import { buildStructure } from './structure.ts';
import type { StructureStore } from './structure.ts';

const adapter: LanguageAdapter = {
  id: 'demo',
  version: '1.0.0',
  protocolVersion: PROTOCOL_VERSION,
  coverage: () => ({ providers: ['normalizer', 'frameworks'] }),
  detect: ({ files }) =>
    Promise.resolve({ files: files.filter((f) => f.endsWith('.ts')).toSorted(), ecosystems: [] }),
  normalizeSlice: () => Promise.resolve(''),
  frameworks: {
    routes: async (repo) => {
      const routes: Route[] = [];
      for (const file of repo.files) {
        const source = await repo.readText(file);
        routes.push(
          ...(await structureOfFile({
            cache: repo.structureCache,
            adapter,
            facet: 'routes',
            file,
            source,
            known: new Set(repo.files),
            compute: () =>
              source.includes('get(')
                ? [
                    {
                      framework: 'demo',
                      method: 'GET',
                      path: '/',
                      file,
                      startLine: 1,
                      endLine: 1,
                      group: file,
                      guards: [],
                      public: false,
                    },
                  ]
                : [],
          })),
        );
      }
      return routes;
    },
  },
};

function memoryStore(): StructureStore & { readonly size: () => number } {
  const entries = new Map<string, string>();
  return {
    get: (key) => Promise.resolve(entries.get(key)),
    put: (key, text) => {
      entries.set(key, text);
      return Promise.resolve();
    },
    size: () => entries.size,
  };
}

const FILES = ['a.ts', 'b.ts', 'c.ts', 'notes.md', 'dist/app.min.js'];

describe('J1b: facts.structure counts parsed and cached files', () => {
  const sources = new Map([
    ['a.ts', 'router.get("/a")'],
    ['b.ts', 'export const b = 1;'],
    ['c.ts', 'export const c = 2;'],
  ]);
  const run = async (store?: StructureStore) =>
    (
      await buildStructure({
        files: FILES,
        config: DEFAULT_CONFIG,
        adapters: [adapter],
        readText: (path) => Promise.resolve(sources.get(path) ?? ''),
        ...(store === undefined ? {} : { store }),
      })
    ).facts;

  it('parses everything without a store, and counts only files an adapter owns', async () => {
    expect(await run()).toEqual({ scope: 'repository', files: 3, parsedFiles: 3, cachedFiles: 0 });
  });

  it('parses everything cold, serves everything warm, and re-parses only the changed file', async () => {
    const store = memoryStore();
    expect(await run(store)).toEqual({
      scope: 'repository',
      files: 3,
      parsedFiles: 3,
      cachedFiles: 0,
    });
    expect(await run(store)).toEqual({
      scope: 'repository',
      files: 3,
      parsedFiles: 0,
      cachedFiles: 3,
    });
    sources.set('b.ts', 'export const b = 99;');
    expect(await run(store)).toEqual({
      scope: 'repository',
      files: 3,
      parsedFiles: 1,
      cachedFiles: 2,
    });
  });
});
