import { PROTOCOL_VERSION, structureOfFile } from '@kawal/adapter-sdk';
import type { LanguageAdapter, RepoReader, Route } from '@kawal/adapter-sdk';
import { compareStrings } from '@kawal/core';

import packageJson from '../package.json' with { type: 'json' };
import { npmDependencies } from './dependencies.ts';
import { createJsTsNormalizer } from './normalizer.ts';
import { createJsTsParsers, hasGrammar, SUPPORTED_EXTENSIONS } from './parsers.ts';
import { describeSource, GRAPH_FUNCTION_LIMIT, linkCallGraph } from './call-graph.ts';
import type { JsFileInfo } from './call-graph.ts';
import {
  describeTsconfig,
  extendsCandidates,
  isTsconfigName,
  MAX_CONFIGS,
  MAX_EXTENDS_DEPTH,
} from './tsconfig.ts';
import type { TsconfigInfo } from './tsconfig.ts';
import { describePackage, parsePnpmWorkspace } from './workspace.ts';
import type { PackageInfo, WorkspaceDeclaration } from './workspace.ts';
import { extractRoutes } from './routes.ts';

/** npm-ecosystem manifests and lockfiles (npm, pnpm, yarn). */
const MANIFESTS = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);

/**
 * Creates the JavaScript/TypeScript adapter (ARCHITECTURE §7.5). It implements detection, the
 * tree-sitter normalizer, and npm dependency resolution (M1); call graph and taint come in M2–M3.
 */
export async function createJsTsAdapter(): Promise<LanguageAdapter> {
  const normalizer = await createJsTsNormalizer();
  const parsers = await createJsTsParsers();
  const adapter = { id: 'js-ts', version: packageJson.version };
  return {
    id: adapter.id,
    version: adapter.version,
    protocolVersion: PROTOCOL_VERSION,
    coverage: () => ({ providers: ['normalizer', 'dependencies', 'frameworks', 'callGraph'] }),
    detect: ({ files }) => {
      const owned = [...new Set(files.filter(isOwned))].sort(compareStrings);
      const ecosystems = owned.some((file) => MANIFESTS.has(baseName(file))) ? ['npm'] : [];
      return Promise.resolve({ files: owned, ecosystems });
    },
    // Errors (unsupported file, bad range) become rejections rather than synchronous throws.
    normalizeSlice: (input) => Promise.resolve().then(() => normalizer.normalizeSlice(input)),
    dependencies: npmDependencies,
    callGraph: {
      build: async (repo, routes) => {
        // Each file's part is cached on its own; imports are resolved against the files of the repo.
        const files = repo.files
          .filter((f) => isOwned(f) && hasGrammar(f))
          .toSorted(compareStrings);
        const known = new Set(files);
        const infos = new Map<string, JsFileInfo>();
        let total = 0;
        for (const file of files) {
          if (total >= GRAPH_FUNCTION_LIMIT) {
            break;
          }
          const info = await structureOfFile({
            cache: repo.structureCache,
            adapter,
            facet: 'calls',
            file,
            source: () => repo.readText(file),
            ...contentIdOf(repo, file),
            known,
            compute: (seen, source) => describeSource(parsers, file, source, seen),
          });
          if (info !== undefined) {
            total += info.functions.length;
            infos.set(file, info);
          }
        }
        // The repository's own packages (package.json files), to follow imports of one into another.
        const packages: PackageInfo[] = [];
        for (const file of repo.files
          .filter((f) => isOwned(f) && baseName(f) === 'package.json')
          .toSorted(compareStrings)) {
          const info = await structureOfFile({
            cache: repo.structureCache,
            adapter,
            facet: 'package',
            file,
            source: () => repo.readText(file),
            ...contentIdOf(repo, file),
            known,
            compute: (_known, source) => describePackage(file, source),
          });
          if (info !== undefined) {
            packages.push(info);
          }
        }
        // pnpm's workspace file lists package folders; read as data, nothing in it is run.
        const declarations: WorkspaceDeclaration[] = [];
        for (const file of repo.files
          .filter((f) => isOwned(f) && baseName(f) === 'pnpm-workspace.yaml')
          .toSorted(compareStrings)) {
          const patterns = parsePnpmWorkspace(await repo.readText(file));
          if (patterns !== undefined) {
            declarations.push({ dir: file.slice(0, Math.max(0, file.lastIndexOf('/'))), patterns });
          }
        }
        // tsconfig `paths`/`baseUrl` are read as data to resolve imports; never given to a tool.
        const tsconfigs: TsconfigInfo[] = [];
        const present = new Set(repo.files);
        const readConfig = async (file: string): Promise<TsconfigInfo | undefined> => {
          const info = await structureOfFile({
            cache: repo.structureCache,
            adapter,
            facet: 'tsconfig',
            file,
            source: () => repo.readText(file),
            ...contentIdOf(repo, file),
            known,
            compute: (_known, source) => describeTsconfig(file, source),
          });
          if (info !== undefined) {
            tsconfigs.push(info);
          }
          return info;
        };
        const seen = new Set<string>();
        let overCap = false;
        let round: string[] = repo.files
          .filter((f) => isOwned(f) && isTsconfigName(baseName(f)))
          .toSorted(compareStrings);
        // Files an `extends` names are read too, whatever their name, as deep as it is followed.
        for (let depth = 0; round.length > 0 && depth <= MAX_EXTENDS_DEPTH + 1; depth += 1) {
          const next = new Set<string>();
          for (const file of round) {
            if (seen.has(file)) {
              continue;
            }
            // More files than the cap: not a truncated list, no aliases at all.
            if (seen.size >= MAX_CONFIGS) {
              overCap = true;
              break;
            }
            seen.add(file);
            const info = await readConfig(file);
            for (const spec of info?.extends ?? []) {
              const target = extendsCandidates(file, spec).find(
                (c) => present.has(c) && !c.split('/').includes('node_modules'),
              );
              if (target !== undefined && !seen.has(target)) {
                next.add(target);
              }
            }
          }
          round = [...next].toSorted(compareStrings);
        }
        return linkCallGraph(infos, routes, packages, declarations, tsconfigs, known, overCap);
      },
    },
    frameworks: {
      routes: async (repo) => {
        const routes: Route[] = [];
        const known = new Set(repo.files);
        for (const file of repo.files.filter((f) => isOwned(f) && hasGrammar(f))) {
          routes.push(
            ...(await structureOfFile({
              cache: repo.structureCache,
              adapter,
              facet: 'routes',
              file,
              source: () => repo.readText(file),
              ...contentIdOf(repo, file),
              known,
              compute: (_known, source) => extractRoutes(parsers, file, source),
            })),
          );
        }
        return routes;
      },
    },
  };
}

function contentIdOf(repo: RepoReader, file: string): { contentId?: string } {
  const contentId = repo.contentId?.(file);
  return contentId === undefined ? {} : { contentId };
}

/**
 * Source files and npm manifests outside installed dependencies. `node_modules` is third-party
 * code: it is analyzed as dependency code (M2), never as part of the repository.
 */
function isOwned(file: string): boolean {
  if (file.split('/').includes('node_modules')) {
    return false;
  }
  const name = baseName(file);
  const dot = name.lastIndexOf('.');
  const extension = dot <= 0 ? '' : name.slice(dot).toLowerCase();
  return (
    MANIFESTS.has(name) ||
    name === 'pnpm-workspace.yaml' ||
    isTsconfigName(name) ||
    SUPPORTED_EXTENSIONS.includes(extension)
  );
}

function baseName(file: string): string {
  return file.slice(file.lastIndexOf('/') + 1);
}
