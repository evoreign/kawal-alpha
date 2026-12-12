import { describe, expect, it } from 'vitest';

import { structureOfFile } from './structure-cache.ts';
import type { StructureCache } from './structure-cache.ts';

function memoryCache(): StructureCache & {
  readonly entries: Map<string, string>;
  readonly notes: string[];
} {
  const entries = new Map<string, string>();
  const notes: string[] = [];
  return {
    entries,
    notes,
    get: (key) => Promise.resolve(entries.get(key)),
    put: (key, text) => {
      entries.set(key, text);
      return Promise.resolve();
    },
    note: (file, outcome) => {
      notes.push(`${file} ${outcome}`);
    },
  };
}

const ADAPTER = { id: 'demo', version: '1.2.3' };

describe('J1a: per-file structure is served from the cache only when it equals a fresh parse', () => {
  const ask = (
    cache: StructureCache,
    source: string,
    known: ReadonlySet<string>,
    compute: (known: { has(path: string): boolean }) => unknown,
    file = 'a.ts',
  ) => structureOfFile({ cache, adapter: ADAPTER, facet: 'x', file, source, known, compute });

  it('returns what the first parse returned, Maps included, without parsing again', async () => {
    const cache = memoryCache();
    const value = { names: new Map([['f', ['a.ts:1:1']]]), count: 1 };
    let parses = 0;
    const parse = () => {
      parses++;
      return value;
    };
    const first = await ask(cache, 'code', new Set(), parse);
    const second = await ask(cache, 'code', new Set(), parse);
    expect(parses).toBe(1);
    expect(second).toEqual(first);
    expect(second).toEqual(value);
    expect(cache.notes).toEqual(['a.ts parsed', 'a.ts cached']);
  });

  it('misses when the content, the path, the adapter version or the format changes', async () => {
    const cache = memoryCache();
    let parses = 0;
    const parse = () => ++parses;
    await ask(cache, 'one', new Set(), parse);
    await ask(cache, 'two', new Set(), parse);
    await ask(cache, 'one', new Set(), parse, 'b.ts');
    await structureOfFile({
      cache,
      adapter: { id: 'demo', version: '9.9.9' },
      facet: 'x',
      file: 'a.ts',
      source: 'one',
      known: new Set(),
      compute: parse,
    });
    expect(parses).toBe(4);
    expect(new Set(cache.entries.keys()).size).toBe(4);
    const again = await ask(cache, 'one', new Set(), parse);
    expect(again).toBe(1);
    expect(parses).toBe(4);
  });

  it('parses again when a file the extraction asked about appeared or went away', async () => {
    const cache = memoryCache();
    const resolveImport = (known: { has(path: string): boolean }) =>
      known.has('lib.ts') ? 'lib.ts' : undefined;
    expect(await ask(cache, 'import', new Set(['a.ts']), resolveImport)).toBeUndefined();
    // Same file set: served from the cache.
    expect(await ask(cache, 'import', new Set(['a.ts']), resolveImport)).toBeUndefined();
    expect(cache.notes).toEqual(['a.ts parsed', 'a.ts cached']);
    // lib.ts now exists: the entry is stale, and the fresh parse sees it.
    expect(await ask(cache, 'import', new Set(['a.ts', 'lib.ts']), resolveImport)).toBe('lib.ts');
  });

  it('treats a damaged entry as a miss', async () => {
    const cache = memoryCache();
    await ask(cache, 'code', new Set(), () => 1);
    for (const key of cache.entries.keys()) {
      cache.entries.set(key, '{ not json');
    }
    expect(await ask(cache, 'code', new Set(), () => 2)).toBe(2);
  });

  it('parses every time without a cache', async () => {
    let parses = 0;
    for (let i = 0; i < 2; i++) {
      await structureOfFile({
        cache: undefined,
        adapter: ADAPTER,
        facet: 'x',
        file: 'a.ts',
        source: 's',
        known: new Set(),
        compute: () => ++parses,
      });
    }
    expect(parses).toBe(2);
  });
});

describe('FR-COST-01: a content ID finds an unchanged file without reading it', () => {
  const ask = (cache: StructureCache, contentId: string, read: () => Promise<string>) =>
    structureOfFile({
      cache,
      adapter: ADAPTER,
      facet: 'x',
      file: 'a.ts',
      source: read,
      contentId,
      known: new Set(),
      compute: (_known, source) => source.length,
    });

  it('reads and parses on a miss, and reads nothing on a hit', async () => {
    const cache = memoryCache();
    let reads = 0;
    const read = () => {
      reads++;
      return Promise.resolve('hello');
    };
    expect(await ask(cache, 'blob-1', read)).toBe(5);
    expect(reads).toBe(1);
    expect(await ask(cache, 'blob-1', read)).toBe(5);
    expect(reads).toBe(1);
    expect(cache.notes).toEqual(['a.ts parsed', 'a.ts cached']);
    // Another content ID is another file content: read and parsed again.
    expect(await ask(cache, 'blob-2', () => Promise.resolve('hello world'))).toBe(11);
  });

  it('does not mix an ID with the hash of the same text', async () => {
    const cache = memoryCache();
    await ask(cache, 'abc', () => Promise.resolve('x'));
    await structureOfFile({
      cache,
      adapter: ADAPTER,
      facet: 'x',
      file: 'a.ts',
      source: 'x',
      known: new Set(),
      compute: () => 1,
    });
    expect(cache.entries.size).toBe(2);
  });
});
