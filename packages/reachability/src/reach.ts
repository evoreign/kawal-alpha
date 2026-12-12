import type { CallGraph, EntryPoint, FunctionFact } from '@kawal/adapter-sdk';
import { compareStrings, scoreRisk } from '@kawal/core';
import type { Finding } from '@kawal/core';

/** How far up the callers the search goes, and how many functions it visits. */
const MAX_DEPTH = 25;
const MAX_VISITED = 20_000;
/** The most routes recorded for one finding. */
const MAX_ROUTES = 5;

/** What {@link applyReachability} needs. */
export interface ReachInput {
  readonly findings: readonly Finding[];
  /** The call graphs of the adapters that built one. */
  readonly graphs: readonly CallGraph[];
  /** Recorded in the evidence, e.g. `reachability@0.1.0`. */
  readonly analyzer: string;
}

/** The finding kinds whose reachability this decides: code weaknesses at a place in a function. */
const REACHABLE_KINDS: ReadonlySet<Finding['kind']> = new Set(['taint']);

/**
 * For each code finding, finds the route handlers that can call the function the finding is in
 * (FR-REACH-01) and, when there are some, re-scores it: `reachable`, with exposure from the
 * guards of those routes (`unauthenticated` when any route reaching it has none, else
 * `authenticated`). The routes and the call chain are added to its evidence, so a reader sees how
 * the code is reached. Fingerprints and ids don't change.
 *
 * A finding no known route reaches is left as it was: the call graph only holds calls that can be
 * resolved without types, so "no route found" means unknown, never "unreachable".
 */
export function applyReachability(input: ReachInput): Finding[] {
  const { functions, callers, entries } = merge(input.graphs);
  if (entries.size === 0) {
    return [...input.findings];
  }
  return input.findings.map((finding) => {
    if (!REACHABLE_KINDS.has(finding.kind)) {
      return finding;
    }
    const inside = containing(
      functions.get(finding.location.file) ?? [],
      finding.location.startLine,
    );
    if (inside === undefined) {
      return finding;
    }
    const routes = routesReaching(inside.id, callers, entries, functions.names);
    if (routes.length === 0) {
      return finding;
    }
    const exposure = routes.some((route) => route.entry.guards.length === 0 && !route.entry.public)
      ? 'unauthenticated'
      : 'authenticated';
    const baseTerm = finding.scores.inputs.base;
    const base = (typeof baseTerm === 'number' ? baseTerm : 50) / 10;
    const { risk, tier, terms } = scoreRisk({ base, reachability: 'reachable', exposure });
    return {
      ...finding,
      scores: {
        ...finding.scores,
        reachability: 'reachable',
        exposure,
        risk,
        inputs: { ...finding.scores.inputs, ...terms },
      },
      tier,
      evidence: [
        ...finding.evidence,
        {
          analyzer: input.analyzer,
          ruleId: 'reachability.route',
          data: {
            routes: routes.map((route) => ({
              route: `${route.entry.method} ${route.entry.path}`.slice(0, 300),
              guards: [...route.entry.guards],
              chain: route.chain,
            })),
          },
        },
      ],
    };
  });
}

// ---------------------------------------------------------------------------- internals

export interface Merged {
  /** Functions by file, plus every function's name by ID. */
  readonly functions: Map<string, FunctionFact[]> & { names: Map<string, string> };
  /** Callee ID to its callers. */
  readonly callers: Map<string, string[]>;
  /** Function ID to the routes it handles. */
  readonly entries: Map<string, EntryPoint[]>;
}

export function merge(graphs: readonly CallGraph[]): Merged {
  const functions = Object.assign(new Map<string, FunctionFact[]>(), {
    names: new Map<string, string>(),
  });
  const callers = new Map<string, string[]>();
  const entries = new Map<string, EntryPoint[]>();
  for (const graph of graphs) {
    for (const fn of graph.functions) {
      functions.set(fn.file, [...(functions.get(fn.file) ?? []), fn]);
      functions.names.set(fn.id, fn.name);
    }
    for (const call of graph.calls) {
      callers.set(call.to, [...(callers.get(call.to) ?? []), call.from]);
    }
    for (const entry of graph.entries) {
      entries.set(entry.function, [...(entries.get(entry.function) ?? []), entry]);
    }
  }
  return { functions, callers, entries };
}

/** The innermost function whose lines include `line`. */
export function containing(
  inFile: readonly FunctionFact[],
  line: number,
): FunctionFact | undefined {
  return inFile
    .filter((fn) => fn.startLine <= line && line <= fn.endLine)
    .toSorted(
      (a, b) => a.endLine - a.startLine - (b.endLine - b.startLine) || compareStrings(a.id, b.id),
    )[0];
}

/** Breadth-first up the callers: for each route handler found, the shortest chain down to `start`. */
export function routesReaching(
  start: string,
  callers: ReadonlyMap<string, readonly string[]>,
  entries: ReadonlyMap<string, readonly EntryPoint[]>,
  names: ReadonlyMap<string, string>,
): { entry: EntryPoint; chain: string[] }[] {
  const found: { entry: EntryPoint; chain: string[] }[] = [];
  /** How each visited function was reached: the function one step closer to `start`. */
  const next = new Map<string, string | undefined>([[start, undefined]]);
  let frontier = [start];
  for (let depth = 0; depth <= MAX_DEPTH && frontier.length > 0; depth++) {
    const following: string[] = [];
    for (const id of frontier.toSorted(compareStrings)) {
      for (const entry of entries.get(id) ?? []) {
        const chain: string[] = [];
        for (let at: string | undefined = id; at !== undefined; at = next.get(at)) {
          chain.push(names.get(at) ?? at);
        }
        found.push({ entry, chain });
      }
      for (const caller of [...(callers.get(id) ?? [])].toSorted(compareStrings)) {
        if (!next.has(caller) && next.size < MAX_VISITED) {
          next.set(caller, id);
          following.push(caller);
        }
      }
    }
    frontier = following;
  }
  return found
    .toSorted(
      (a, b) =>
        a.chain.length - b.chain.length ||
        compareStrings(a.entry.method + a.entry.path, b.entry.method + b.entry.path),
    )
    .slice(0, MAX_ROUTES);
}
