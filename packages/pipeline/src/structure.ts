import { selectAdapters } from '@kawal/adapter-host';
import type {
  CallGraph,
  LanguageAdapter,
  RepoReader,
  Route,
  StructureCache,
} from '@kawal/adapter-sdk';
import { filterPaths, KawalError } from '@kawal/core';
import type { KawalConfig, ScanFacts } from '@kawal/core';

import { GENERATED_FILES, sortedRoutes } from './scan.ts';
import type { RepositoryMap } from './scan.ts';

/** The structure facts of a result: what the whole-repository structure pass did. */
export type StructureFacts = NonNullable<ScanFacts['structure']>;

/** Where cached per-file structure is kept; the pipeline adds the counting. */
export interface StructureStore {
  get(key: string): Promise<string | undefined>;
  put(key: string, text: string): Promise<void>;
}

/** Everything the structure pass needs. It does no I/O of its own and has no clock. */
export interface StructureInput {
  /** Every file of the snapshot (repository-relative POSIX paths). */
  readonly files: readonly string[];
  readonly config: KawalConfig;
  readonly adapters: readonly LanguageAdapter[];
  readonly readText: (path: string) => Promise<string>;
  /** Without a store, every file is parsed. */
  readonly store?: StructureStore;
  /**
   * An ID per file that changes whenever the file's content does (a git blob ID the caller read
   * from git for files it knows are unmodified). A cached file with an ID is served without being
   * read; a file without one is read and hashed.
   */
  readonly contentIds?: ReadonlyMap<string, string>;
}

/**
 * The whole-repository structure pass (ADR-019 step 1): every adapter with a routes or call graph
 * provider reads every file in scope that it owns, serving unchanged files from the store. The
 * routes and call graphs are returned as the {@link RepositoryMap} (step 2 scores with it), with
 * how many files were parsed and how many came from the cache. The caller times it.
 * A provider that throws is skipped (NFR-08), and the files it had read still count.
 */
export async function buildStructure(
  input: StructureInput,
): Promise<{ facts: Omit<StructureFacts, 'millis'>; map: RepositoryMap }> {
  const files = filterPaths(input.files, input.config.paths?.include, [
    ...GENERATED_FILES,
    ...(input.config.paths?.exclude ?? []),
  ]);
  const selected = await selectAdapters(input.adapters, { files });
  const outcomes = new Map<string, { parsed: boolean }>();
  const cache: StructureCache = {
    get: (key) => input.store?.get(key) ?? Promise.resolve(undefined),
    put: (key, text) => input.store?.put(key, text) ?? Promise.resolve(),
    note: (file, outcome) => {
      const seen = outcomes.get(file);
      outcomes.set(file, { parsed: outcome === 'parsed' || seen?.parsed === true });
    },
  };
  const readerFor = (adapter: LanguageAdapter, owned: ReadonlySet<string>): RepoReader => ({
    files: [...owned],
    readText: (path) =>
      owned.has(path)
        ? input.readText(path)
        : Promise.reject(
            new KawalError('SCAN_FILE_DENIED', `Adapter "${adapter.id}" may not read "${path}".`),
          ),
    structureCache: cache,
    contentId: (path) => (owned.has(path) ? input.contentIds?.get(path) : undefined),
  });
  const routes: Route[] = [];
  for (const { adapter, detection } of selected) {
    const owned = new Set(detection.files);
    try {
      routes.push(...((await adapter.frameworks?.routes(readerFor(adapter, owned))) ?? []));
    } catch {
      // Fails soft: this adapter's routes are left out.
    }
  }
  const graphs: CallGraph[] = [];
  for (const { adapter, detection } of selected) {
    try {
      const graph = await adapter.callGraph?.build(
        readerFor(adapter, new Set(detection.files)),
        routes,
      );
      if (graph !== undefined) {
        graphs.push(graph);
      }
    } catch {
      // Fails soft.
    }
  }
  const parsedFiles = [...outcomes.values()].filter((o) => o.parsed).length;
  return {
    facts: {
      scope: 'repository',
      files: outcomes.size,
      parsedFiles,
      cachedFiles: outcomes.size - parsedFiles,
    },
    map: { routes: sortedRoutes(routes), graphs },
  };
}
