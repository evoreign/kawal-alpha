import type { Route } from '@kawal/adapter-sdk';
import { compareStrings, isHygienePath, shippedCallers } from '@kawal/core';
import type { DependencyFact, Finding, RepoMap } from '@kawal/core';

export const MAX_MODULES = 30;
export const MAX_HUBS = 10;
export const MAX_SINKS = 20;
export const MAX_DEPENDENCIES = 30;

export interface RepoMapInput {
  /** The files in scope. */
  readonly files: readonly string[];
  /** True for a change scan: the map then covers the changed files only. */
  readonly changeScan: boolean;
  readonly routes: readonly Route[];
  readonly callGraph?: {
    readonly functions: readonly {
      readonly id: string;
      readonly file: string;
      readonly name: string;
      readonly startLine: number;
    }[];
    readonly calls: readonly { readonly from: string; readonly to: string }[];
  };
  readonly findings: readonly Finding[];
  readonly dependencies: readonly DependencyFact[];
}

/** A file's directory down to two levels: `src/routes/a.ts` is `src/routes`, `a.ts` is `.`. */
function moduleOf(file: string): string {
  const parts = file.split('/').slice(0, -1);
  return parts.length === 0 ? '.' : parts.slice(0, 2).join('/');
}

const TIER_RANK = { block: 0, warn: 1, info: 2 } as const;

/**
 * A short, bounded map of the scanned code (FR-MAP-01), from facts only. Modules are directories
 * (two levels deep); clustering the call graph can replace that later without changing the shape.
 * Every list is sorted with explicit comparators and cut at its limit.
 */
export function buildRepoMap(input: RepoMapInput): RepoMap {
  const modules = new Map<
    string,
    { files: number; functions: number; routes: number; unguardedRoutes: number }
  >();
  const moduleEntry = (path: string) => {
    const entry = modules.get(path) ?? { files: 0, functions: 0, routes: 0, unguardedRoutes: 0 };
    modules.set(path, entry);
    return entry;
  };
  for (const file of input.files) {
    moduleEntry(moduleOf(file)).files += 1;
  }
  for (const fn of input.callGraph?.functions ?? []) {
    moduleEntry(moduleOf(fn.file)).functions += 1;
  }
  for (const route of input.routes) {
    const entry = moduleEntry(moduleOf(route.file));
    entry.routes += 1;
    if (!route.public && route.guards.length === 0) {
      entry.unguardedRoutes += 1;
    }
  }
  // Hubs are the functions shipped code leans on: callers in tests do not count, and a helper that
  // lives in a test file is not a hub of the application.
  const callers = shippedCallers(input.callGraph?.functions ?? [], input.callGraph?.calls ?? []);
  const hubs = (input.callGraph?.functions ?? [])
    .filter((fn) => !isHygienePath(fn.file))
    .map((fn) => ({
      function: fn.id,
      name: fn.name,
      file: fn.file,
      line: fn.startLine,
      callers: callers.get(fn.id)?.size ?? 0,
    }))
    .filter((hub) => hub.callers > 0)
    .toSorted(
      (a, b) =>
        b.callers - a.callers ||
        compareStrings(a.file, b.file) ||
        a.line - b.line ||
        compareStrings(a.function, b.function),
    )
    .slice(0, MAX_HUBS);
  const sinks = input.findings
    .filter((f) => (f.path?.length ?? 0) > 0 && f.status !== 'ignored' && f.status !== 'resolved')
    .map((f) => ({
      file: f.location.file,
      line: f.location.startLine,
      title: f.title.slice(0, 300),
      tier: f.tier,
    }))
    .toSorted(
      (a, b) =>
        TIER_RANK[a.tier] - TIER_RANK[b.tier] ||
        compareStrings(a.file, b.file) ||
        a.line - b.line ||
        compareStrings(a.title, b.title),
    )
    .slice(0, MAX_SINKS);
  const seen = new Set<string>();
  const dependencies = input.dependencies
    .filter((d) => d.direct && d.scope !== 'dev')
    .toSorted(
      (a, b) =>
        compareStrings(a.ecosystem, b.ecosystem) ||
        compareStrings(a.name, b.name) ||
        compareStrings(a.version, b.version),
    )
    .filter((d) => {
      const key = `${d.ecosystem}\u0000${d.name}\u0000${d.version}`;
      return seen.has(key) ? false : (seen.add(key), true);
    })
    .slice(0, MAX_DEPENDENCIES)
    .map(({ ecosystem, name, version }) => ({ ecosystem, name, version }));
  // The generated type is a union of fixed-length tuples (the schema has maxItems), so cast.
  return {
    scope: input.changeScan ? 'changed_files' : 'all_files',
    modules: [...modules]
      .map(([path, counts]) => ({ path, ...counts }))
      .toSorted(
        (a, b) => b.files + b.functions - (a.files + a.functions) || compareStrings(a.path, b.path),
      )
      .slice(0, MAX_MODULES),
    hubs,
    sinks,
    dependencies,
  } as RepoMap;
}
