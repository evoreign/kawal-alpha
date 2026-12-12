import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import type { LanguageAdapter, RepoReader, StructureCache } from '@kawal/adapter-sdk';

import { createGenericAdapter } from './adapter.ts';

let adapter: LanguageAdapter;
beforeAll(async () => {
  adapter = await createGenericAdapter();
});

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures');

function sources(...fixtures: string[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const fixture of fixtures) {
    const root = path.join(FIXTURES, fixture);
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(?:py|go)$|^go\.mod$/.test(entry.name)) {
          found.set(
            `${fixture.split('/')[0] ?? ''}/${path.relative(root, full).split(path.sep).join('/')}`,
            readFileSync(full, 'utf8'),
          );
        }
      }
    };
    walk(root);
  }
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
  return { cache, outcomes };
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

describe('J1a: the generic adapter caches each Python and Go file and gets the same structure', () => {
  it('a cached entry equals a fresh parse (Python and Go together)', async () => {
    const files = sources('python/flask-interfile', 'go/http-interfile');
    expect([...files.keys()].some((f) => f.endsWith('.py'))).toBe(true);
    expect([...files.keys()].some((f) => f.endsWith('.go'))).toBe(true);
    const fresh = await structureOf(reader(files));
    const { cache, outcomes } = memoryCache();
    const cold = await structureOf(reader(files, cache));
    const warm = await structureOf(reader(files, cache));
    expect(cold).toEqual(fresh);
    expect(warm).toEqual(fresh);
    expect(fresh.graph?.functions.length).toBeGreaterThan(0);
    expect(fresh.routes.length).toBeGreaterThan(0);
    for (const notes of outcomes.values()) {
      expect(notes.slice(0, notes.length / 2).every((n) => n === 'parsed')).toBe(true);
      expect(notes.slice(notes.length / 2).every((n) => n === 'cached')).toBe(true);
    }
  });

  it('a changed file misses the cache and the others still hit', async () => {
    const files = sources('python/flask-interfile', 'go/http-interfile');
    const { cache, outcomes } = memoryCache();
    await structureOf(reader(files, cache));
    outcomes.clear();
    const changed = [...files.keys()].filter((f) => f.endsWith('.py')).toSorted()[0] ?? '';
    const edited = new Map(files).set(
      changed,
      `${files.get(changed) ?? ''}\ndef added():\n    return 1\n`,
    );
    const after = await structureOf(reader(edited, cache));
    expect(after).toEqual(await structureOf(reader(edited)));
    expect(outcomes.get(changed)?.includes('parsed')).toBe(true);
    for (const [file, notes] of outcomes) {
      if (file !== changed) {
        expect(notes.every((n) => n === 'cached')).toBe(true);
      }
    }
  });
});
