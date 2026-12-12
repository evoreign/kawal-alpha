/** What {@link traceDependencies} needs: the edges of a lockfile and the project's own roots. */
export interface DependencyEdges {
  /** Each installed package (any unique ID) to the packages it depends on. */
  readonly edges: ReadonlyMap<string, readonly string[]>;
  /** The packages the project declares for production, and for development only. */
  readonly prodRoots: readonly string[];
  readonly devRoots: readonly string[];
  /** The name to show for a package ID, e.g. `webpack`. */
  readonly nameOf: (id: string) => string;
}

/** Why a package is installed (FR-SCA-01). */
export interface DependencyTrace {
  /** `dev` when no production dependency leads to it. */
  readonly scope: 'prod' | 'dev';
  /** Names from the declared dependency to this package, e.g. `['webpack', 'ws']`; one for a root. */
  readonly via: readonly string[];
}

/** The longest path kept; a deeper chain keeps its start and end and says nothing in between. */
const MAX_VIA = 8;

/**
 * For each package reachable from the project's roots, whether production code depends on it and
 * the shortest chain of packages that pulls it in. A breadth-first walk from the production roots
 * first, then from the development roots over what is left, with roots and edges taken in sorted
 * order so the same lockfile always gives the same paths. A package no root leads to is absent.
 */
export function traceDependencies(input: DependencyEdges): Map<string, DependencyTrace> {
  const traces = new Map<string, DependencyTrace>();
  const walk = (roots: readonly string[], scope: 'prod' | 'dev'): void => {
    const paths = new Map<string, readonly string[]>();
    let frontier: string[] = [];
    for (const root of [...new Set(roots)].toSorted()) {
      if (!paths.has(root)) {
        paths.set(root, [root]);
        frontier.push(root);
      }
    }
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const id of frontier) {
        const here = paths.get(id) ?? [id];
        for (const target of [...new Set(input.edges.get(id) ?? [])].toSorted()) {
          if (!paths.has(target)) {
            paths.set(target, [...here, target]);
            next.push(target);
          }
        }
      }
      frontier = next;
    }
    for (const [id, path] of paths) {
      if (!traces.has(id)) {
        traces.set(id, { scope, via: shorten(path.map(input.nameOf)) });
      }
    }
  };
  walk(input.prodRoots, 'prod');
  walk(input.devRoots, 'dev');
  return traces;
}

function shorten(names: readonly string[]): readonly string[] {
  return names.length <= MAX_VIA
    ? names
    : [...names.slice(0, MAX_VIA - 2), '…', ...names.slice(-1)];
}
