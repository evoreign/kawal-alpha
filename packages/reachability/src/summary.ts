import type { CallGraph, EntryPoint, ExternalCall, FunctionFact } from '@kawal/adapter-sdk';
import { compareStrings } from '@kawal/core';

/** How much of a graph goes into a scan result. */
export interface GraphLimits {
  readonly functions: number;
  readonly calls: number;
}

/** The defaults: enough for a large service, small enough for a report. */
export const DEFAULT_LIMITS: GraphLimits = { functions: 5000, calls: 20_000 };

/** A call graph as the scan result holds it. */
export interface GraphSummary {
  readonly truncated: boolean;
  readonly functions: readonly FunctionFact[];
  readonly calls: readonly { readonly from: string; readonly to: string }[];
  readonly entries: readonly EntryPoint[];
  readonly externals: readonly ExternalCall[];
}

/**
 * The graphs of all adapters as one summary for the scan result (FR-REACH-01), sorted so the same
 * code gives the same bytes. When it is larger than the limits, the functions that a route handler
 * can call (directly or not) are kept first, then the rest in ID order; calls are kept only between
 * kept functions. `truncated` says so.
 */
export function summarizeCallGraph(
  graphs: readonly CallGraph[],
  limits: GraphLimits = DEFAULT_LIMITS,
): GraphSummary | undefined {
  const functions = graphs
    .flatMap((g) => g.functions)
    .map(({ id, file, name, startLine, endLine, params }) => ({
      id,
      file,
      name,
      startLine,
      endLine,
      ...(params === undefined ? {} : { params }),
    }))
    .toSorted((a, b) => compareStrings(a.id, b.id));
  if (functions.length === 0) {
    return undefined;
  }
  const calls = graphs
    .flatMap((g) => g.calls)
    .toSorted((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  const entries = graphs
    .flatMap((g) => g.entries)
    .toSorted(
      (a, b) => compareStrings(a.function, b.function) || compareStrings(a.method, b.method),
    );
  const externals = graphs
    .flatMap((g) => g.externals ?? [])
    .toSorted(
      (a, b) =>
        compareStrings(a.from, b.from) ||
        compareStrings(a.module, b.module) ||
        compareStrings(a.symbol, b.symbol),
    );
  if (functions.length <= limits.functions && calls.length <= limits.calls) {
    return {
      truncated: false,
      functions,
      calls,
      entries,
      externals: externals.slice(0, limits.calls),
    };
  }
  // Too large: keep what the routes can reach first.
  const callees = new Map<string, string[]>();
  for (const call of calls) {
    callees.set(call.from, [...(callees.get(call.from) ?? []), call.to]);
  }
  const seen = new Set<string>();
  let frontier = entries.map((e) => e.function).toSorted(compareStrings);
  while (frontier.length > 0 && seen.size < limits.functions) {
    const next: string[] = [];
    for (const id of frontier) {
      if (!seen.has(id) && seen.size < limits.functions) {
        seen.add(id);
        next.push(...(callees.get(id) ?? []));
      }
    }
    frontier = next;
  }
  const kept = new Set(seen);
  for (const fn of functions) {
    if (kept.size >= limits.functions) {
      break;
    }
    kept.add(fn.id);
  }
  return {
    truncated: true,
    functions: functions.filter((fn) => kept.has(fn.id)),
    calls: calls.filter((c) => kept.has(c.from) && kept.has(c.to)).slice(0, limits.calls),
    entries: entries.filter((e) => kept.has(e.function)),
    externals: externals.filter((e) => kept.has(e.from)).slice(0, limits.calls),
  };
}
