import { PROTOCOL_VERSION, structureOfFile } from '@kawal/adapter-sdk';
import type { LanguageAdapter, RepoReader, Route } from '@kawal/adapter-sdk';
import { compareStrings, whitespaceNormalizer } from '@kawal/core';

import packageJson from '../package.json' with { type: 'json' };
import { genericDependencies } from './dependencies.ts';
import {
  describeGoSource,
  GO_FUNCTION_LIMIT,
  linkGoCallGraph,
  readGoModules,
} from './go-call-graph.ts';
import type { GoFileInfo } from './go-call-graph.ts';
import { createGoParser } from './go-parser.ts';
import { extractGoRoutes } from './go-routes.ts';
import {
  describePythonSource,
  linkPythonCallGraph,
  PYTHON_FUNCTION_LIMIT,
} from './python-call-graph.ts';
import type { PythonFileInfo } from './python-call-graph.ts';
import { createPythonParser } from './python-parser.ts';
import { extractPythonRoutes } from './python-routes.ts';

/** Source and manifest files the generic adapter covers today. */
const EXTENSIONS = new Set(['.py', '.pyi', '.go', '.tf', '.tfvars']);
const MANIFESTS: Readonly<Record<string, string>> = {
  'go.mod': 'go',
  'go.sum': 'go',
  'poetry.lock': 'pypi',
  'uv.lock': 'pypi',
  'pdm.lock': 'pypi',
  'Pipfile.lock': 'pypi',
  Pipfile: 'pypi',
  'pyproject.toml': 'pypi',
};
/** Installed third-party code and caches, never part of the repository's own code. */
const SKIPPED = new Set(['node_modules', '.venv', 'venv', '__pycache__', 'vendor']);

/**
 * The generic adapter (ARCHITECTURE §7.2, FR-LANG-05): Tier 3 coverage for languages without a
 * dedicated adapter. M1 covers Python, Go, and Terraform files, resolves PyPI and Go dependencies,
 * and normalizes with the parser-free fallback. Pattern rules (Opengrep) come next in M1.
 */
export async function createGenericAdapter(): Promise<LanguageAdapter> {
  const python = await createPythonParser();
  const go = await createGoParser();
  const pythonFiles = (files: readonly string[]) =>
    files.filter((f) => f.toLowerCase().endsWith('.py') && isOwned(f));
  const goFiles = (files: readonly string[]) =>
    files.filter((f) => f.toLowerCase().endsWith('.go') && !f.endsWith('_test.go') && isOwned(f));
  const adapter = { id: 'generic', version: packageJson.version };
  /** One file's part of a structure, from the cache when the file is unchanged. */
  const perFile = async <T>(
    repo: RepoReader,
    facet: string,
    file: string,
    known: ReadonlySet<string>,
    compute: (known: { has(path: string): boolean }, source: string) => T,
  ): Promise<T> => {
    const contentId = repo.contentId?.(file);
    return structureOfFile({
      cache: repo.structureCache,
      adapter,
      facet,
      file,
      source: () => repo.readText(file),
      ...(contentId === undefined ? {} : { contentId }),
      known,
      compute,
    });
  };
  return {
    id: adapter.id,
    version: adapter.version,
    protocolVersion: PROTOCOL_VERSION,
    coverage: () => ({ providers: ['normalizer', 'dependencies', 'frameworks', 'callGraph'] }),
    detect: ({ files }) => {
      const owned = [...new Set(files.filter(isOwned))].toSorted(compareStrings);
      const ecosystems = new Set<string>();
      for (const file of owned) {
        const name = baseName(file);
        if (/^requirements[\w.-]*\.txt$/i.test(name)) {
          ecosystems.add('pypi');
        } else if (MANIFESTS[name] !== undefined) {
          ecosystems.add(MANIFESTS[name]);
        }
      }
      return Promise.resolve({
        files: owned,
        ecosystems: [...ecosystems].toSorted(compareStrings),
      });
    },
    // Errors (bad range) become rejections rather than synchronous throws.
    normalizeSlice: (input) =>
      Promise.resolve().then(() => whitespaceNormalizer.normalizeSlice(input)),
    dependencies: genericDependencies,
    frameworks: {
      routes: async (repo) => {
        const routes: Route[] = [];
        const none = new Set<string>();
        for (const file of pythonFiles(repo.files)) {
          routes.push(
            ...(await perFile(repo, 'python-routes', file, none, (_known, source) =>
              extractPythonRoutes(python, file, source),
            )),
          );
        }
        for (const file of goFiles(repo.files)) {
          routes.push(
            ...(await perFile(repo, 'go-routes', file, none, (_known, source) =>
              extractGoRoutes(go, file, source),
            )),
          );
        }
        return routes;
      },
    },
    callGraph: {
      build: async (repo, routes) => {
        const pyFiles = pythonFiles(repo.files).toSorted(compareStrings);
        const pyKnown = new Set(pyFiles);
        const pyInfos = new Map<string, PythonFileInfo>();
        let pyTotal = 0;
        for (const file of pyFiles) {
          if (pyTotal >= PYTHON_FUNCTION_LIMIT) {
            break;
          }
          const info = await perFile(repo, 'python-calls', file, pyKnown, (seen, source) =>
            describePythonSource(python, file, source, seen),
          );
          if (info !== undefined) {
            pyTotal += info.functions.length;
            pyInfos.set(file, info);
          }
        }
        const graph = linkPythonCallGraph(pyInfos, routes);
        const goInfos: GoFileInfo[] = [];
        let goTotal = 0;
        const goList = goFiles(repo.files).toSorted(compareStrings);
        for (const file of goList) {
          if (goTotal >= GO_FUNCTION_LIMIT) {
            break;
          }
          const info = await perFile(repo, 'go-calls', file, new Set(), (_known, source) =>
            describeGoSource(go, file, source),
          );
          if (info !== undefined) {
            goTotal += info.functions.length;
            goInfos.push(info);
          }
        }
        if (goList.length === 0) {
          return graph;
        }
        const mods = new Map<string, string>();
        for (const file of repo.files.filter((f) => baseName(f) === 'go.mod' && isOwned(f))) {
          mods.set(file, await repo.readText(file));
        }
        const goGraph = linkGoCallGraph(goInfos, readGoModules(mods), routes);
        // Each graph is sorted; the union is sorted again.
        return {
          functions: [...graph.functions, ...goGraph.functions].toSorted((a, b) =>
            compareStrings(a.id, b.id),
          ),
          calls: [...graph.calls, ...goGraph.calls].toSorted(
            (a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to),
          ),
          entries: [...graph.entries, ...goGraph.entries],
          externals: [...(graph.externals ?? []), ...(goGraph.externals ?? [])].toSorted(
            (a, b) =>
              compareStrings(a.from, b.from) ||
              compareStrings(a.module, b.module) ||
              compareStrings(a.symbol, b.symbol),
          ),
        };
      },
    },
  };
}

function isOwned(file: string): boolean {
  if (file.split('/').some((segment) => SKIPPED.has(segment))) {
    return false;
  }
  const name = baseName(file);
  const dot = name.lastIndexOf('.');
  return (
    EXTENSIONS.has(dot <= 0 ? '' : name.slice(dot).toLowerCase()) ||
    MANIFESTS[name] !== undefined ||
    /^requirements[\w.-]*\.txt$/i.test(name)
  );
}

function baseName(file: string): string {
  return file.slice(file.lastIndexOf('/') + 1);
}
