import type { EntryPoint } from '@kawal/adapter-sdk';
import { compareStrings, hygieneReason, shippedCallers } from '@kawal/core';
import type { FactsDiffEntry, Finding, RiskArea, RiskFunction, RiskSignal } from '@kawal/core';
import { reachedFrom } from '@kawal/facts-diff';

/** At most this many functions and files are kept; the rest are cut (the lowest scores first). */
export const MAX_FUNCTIONS = 50;
export const MAX_AREAS = 20;

export interface RiskInput {
  /** The functions of the files in scope, the calls between them, and the route entry points. */
  readonly callGraph: {
    readonly truncated: boolean;
    readonly functions: readonly {
      readonly id: string;
      readonly file: string;
      readonly name: string;
      readonly startLine: number;
      readonly endLine: number;
    }[];
    readonly calls: readonly { readonly from: string; readonly to: string }[];
    readonly entries: readonly EntryPoint[];
  };
  /**
   * The lines each file's change touched, as `[first, last]` pairs. A file that is not listed
   * counts as changed throughout; undefined means the ranges are unknown (every function in the
   * scanned files counts as changed).
   */
  readonly changedLines?: Readonly<Record<string, readonly (readonly [number, number])[]>>;
  readonly findings: readonly Finding[];
  /** The entries of the facts diff, to credit functions whose structure the change altered. */
  readonly diff: readonly FactsDiffEntry[];
}

export interface RiskResult {
  readonly lineRangesKnown: boolean;
  readonly truncated: boolean;
  readonly functions: readonly RiskFunction[];
  readonly areas: readonly RiskArea[];
}

/**
 * The weights. They are a first guess, kept in one table so they can be tuned against the labelled
 * fixtures in bench/ and so a reader can see them. Every point a function gets is listed as a
 * signal with the fact behind it; nothing is added that the list does not show.
 */
const POINTS = {
  routeReachable: 10,
  publicRoute: 15,
  // No guard was found, which is not the same as knowing there is none: an adapter sees only the
  // guards it understands (an app-wide check in another file, or an unknown framework, is missed).
  noGuardFound: 8,
  block: 40,
  warn: 20,
  info: 5,
  taintSink: 15,
  fanInPerCaller: 1,
  fanInMax: 10,
} as const;

const DIFF_POINTS: Partial<Record<FactsDiffEntry['kind'], number>> = {
  guard_removed: 25,
  route_made_public: 25,
  route_added: 10,
  newly_reachable: 10,
  signature_changed: 8,
  callers_changed: 4,
};

/**
 * Ranks where a reviewer's attention should go first (FR-RISK-01..03), from facts only: the changed
 * functions, what routes reach them, the findings in them, how many functions call them, and what
 * the facts diff says about them. A function's score is the sum of its signals' points, and the
 * signals are returned with it. A name is never a signal.
 */
export function rankChange(input: RiskInput): RiskResult {
  const { callGraph, changedLines } = input;
  const reached = reachedFrom(callGraph);
  // Fan-in is the number of places in shipped code that call a function; tests do not count.
  const callers = shippedCallers(callGraph.functions, callGraph.calls);
  const scored: RiskFunction[] = [];
  for (const fn of callGraph.functions) {
    const spans = changedLines?.[fn.file];
    const changed =
      spans === undefined ||
      spans.some(([first, last]) => first <= fn.endLine && last >= fn.startLine);
    if (!changed) {
      continue;
    }
    const signals: RiskSignal[] = [];
    const entry = reached.get(fn.id);
    if (entry !== undefined) {
      signals.push({
        name: 'route_reachable',
        points: POINTS.routeReachable,
        detail: `reached from ${entry.method} ${entry.path}`,
      });
      if (entry.public || entry.guards.length === 0) {
        signals.push({
          name: 'public_route',
          points: entry.public ? POINTS.publicRoute : POINTS.noGuardFound,
          detail: entry.public
            ? `${entry.method} ${entry.path} is marked public`
            : `${entry.method} ${entry.path}: no guard found`,
        });
      }
    }
    signals.push(...findingSignals(input.findings, fn));
    const callerCount = callers.get(fn.id)?.size ?? 0;
    if (callerCount > 0) {
      signals.push({
        name: 'fan_in',
        points: Math.min(callerCount * POINTS.fanInPerCaller, POINTS.fanInMax),
        detail: `${String(callerCount)} caller${callerCount === 1 ? '' : 's'}`,
      });
    }
    signals.push(...diffSignals(input.diff, fn, callGraph.entries));
    const positive = signals.reduce((sum, s) => sum + s.points, 0);
    const reason = hygieneReason(fn.file);
    if (reason !== undefined && positive > 0) {
      signals.push({ name: 'hygiene_discount', points: -positive, detail: reason });
    }
    if (signals.length > 0) {
      scored.push({
        function: fn.id,
        name: fn.name,
        file: fn.file,
        startLine: fn.startLine,
        endLine: fn.endLine,
        score: signals.reduce((sum, s) => sum + s.points, 0),
        signals: signals.map((s) => ({ ...s, detail: s.detail.slice(0, 1000) })),
      });
    }
  }
  const ranked = scored.toSorted(
    (a, b) =>
      b.score - a.score ||
      compareStrings(a.file, b.file) ||
      a.startLine - b.startLine ||
      compareStrings(a.function, b.function),
  );
  return {
    lineRangesKnown: changedLines !== undefined,
    truncated: ranked.length > MAX_FUNCTIONS,
    functions: ranked.slice(0, MAX_FUNCTIONS),
    areas: areasOf(ranked),
  };
}

interface Located {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}

function inside(file: string, line: number, fn: Located): boolean {
  return file === fn.file && line >= fn.startLine && line <= fn.endLine;
}

/** Findings placed in the function, and findings whose path ends (sink) in it. */
function findingSignals(findings: readonly Finding[], fn: Located): RiskSignal[] {
  const signals: RiskSignal[] = [];
  for (const finding of findings) {
    if (finding.status === 'ignored' || finding.status === 'resolved') {
      continue;
    }
    const sink = (finding.path ?? []).find((step) => step.role === 'sink')?.location;
    const here = inside(finding.location.file, finding.location.startLine, fn);
    const sinkHere = sink !== undefined && inside(sink.file, sink.startLine, fn);
    if (!here && !sinkHere) {
      continue;
    }
    // A finding that was already there before the change counts for half.
    const full =
      finding.tier === 'block' ? POINTS.block : finding.tier === 'warn' ? POINTS.warn : POINTS.info;
    const isNew = finding.status === 'new';
    const place = `${finding.location.file}:${String(finding.location.startLine)}`;
    signals.push({
      name: 'has_finding',
      points: isNew ? full : Math.floor(full / 2),
      detail: `${finding.title} (${finding.tier}, ${isNew ? 'new' : 'already there'}) at ${place}`,
    });
    if (sinkHere) {
      signals.push({
        name: 'taint_sink_here',
        points: POINTS.taintSink,
        detail: `input reaches a dangerous call here (${finding.title})`,
      });
    }
  }
  return signals;
}

/** What the facts diff says about this function, one signal per kind. */
function diffSignals(
  diff: readonly FactsDiffEntry[],
  fn: Located & { readonly id: string },
  entries: readonly EntryPoint[],
): RiskSignal[] {
  const routeOf = new Map(entries.map((e) => [`${e.method} ${e.path}`, e.function]));
  const signals = new Map<string, RiskSignal>();
  for (const entry of diff) {
    const points = DIFF_POINTS[entry.kind];
    if (points === undefined) {
      continue;
    }
    const isRouteKind =
      entry.kind === 'guard_removed' ||
      entry.kind === 'route_made_public' ||
      entry.kind === 'route_added';
    const concerns = isRouteKind
      ? routeOf.get(entry.subject) === fn.id
      : entry.file !== undefined && entry.line !== undefined && inside(entry.file, entry.line, fn);
    if (concerns && !signals.has(entry.kind)) {
      signals.set(entry.kind, { name: 'facts_diff', points, detail: entry.detail });
    }
  }
  return [...signals.values()];
}

function areasOf(functions: readonly RiskFunction[]): RiskArea[] {
  const byFile = new Map<string, RiskFunction[]>();
  for (const fn of functions) {
    byFile.set(fn.file, [...(byFile.get(fn.file) ?? []), fn]);
  }
  const areas: RiskArea[] = [];
  for (const [path, fns] of byFile) {
    const score = fns.reduce((sum, fn) => sum + fn.score, 0);
    if (score <= 0) {
      continue;
    }
    const signals = fns
      .flatMap((fn) => fn.signals)
      .filter((s) => s.points > 0)
      .toSorted((a, b) => b.points - a.points || compareStrings(a.detail, b.detail));
    const reasons: string[] = [];
    for (const signal of signals) {
      if (!reasons.includes(signal.detail) && reasons.length < 5) {
        reasons.push(signal.detail);
      }
    }
    areas.push({ path, score, reasons: reasons as RiskArea['reasons'] });
  }
  return areas
    .toSorted((a, b) => b.score - a.score || compareStrings(a.path, b.path))
    .slice(0, MAX_AREAS);
}
