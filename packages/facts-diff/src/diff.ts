import type { EntryPoint, FunctionFact, Route } from '@kawal/adapter-sdk';
import { findRemovedGuards, sameRoute } from '@kawal/authz';
import { compareStrings, isHygienePath, sha256Hex, shippedCallers } from '@kawal/core';
import type { DependencyFact, FactsDiffEntry, Finding } from '@kawal/core';

/** More entries than this are cut (the result says so); they are sorted first, so the cut is stable. */
export const MAX_ENTRIES = 500;

/** The facts of one side of a change (the merge base, or the new version), for the files it covers. */
export interface DiffSide {
  readonly routes: readonly Route[];
  readonly callGraph?: {
    readonly truncated: boolean;
    readonly functions: readonly FunctionFact[];
    readonly calls: readonly { readonly from: string; readonly to: string }[];
    readonly entries: readonly EntryPoint[];
  };
  /** Undefined when the side's packages were not resolved: then no dependency is compared. */
  readonly dependencies?: readonly DependencyFact[];
}

export interface DiffInput {
  readonly base: DiffSide;
  readonly head: DiffSide;
  /** The findings of the new version, to point entries at the finding that says the same thing. */
  readonly findings: readonly Finding[];
}

export interface FactsDiff {
  readonly truncated: boolean;
  readonly entries: readonly FactsDiffEntry[];
}

type Kind = FactsDiffEntry['kind'];

/** A draft entry: the id is made from the kind, the subject and `seed` once all are known. */
interface Draft extends Omit<FactsDiffEntry, 'id'> {
  readonly seed?: string;
}

/**
 * What changed in the structure between the merge base and the new version (FR-DIFF-01). Both sides
 * hold only the files the change touched, so every comparison is between those files; a thing in a
 * file the change did not touch is on neither side, and is never reported as added or removed.
 *
 * Matching rules, so the output is the same for the same inputs:
 * - routes are the same across the change by framework, method and path (added, removed) or by
 *   router, method and path (guards, as in FR-AUTH-05);
 * - functions are the same by file and name; a name that appears twice in a file on either side is
 *   ambiguous and skipped, never guessed;
 * - a call that is missing means unknown (ADR-014): "newly reachable" says the call graph now
 *   proves a route reaches the function, not that it could not before.
 */
export function diffFacts(input: DiffInput): FactsDiff {
  const drafts = [
    ...routeEntries(input),
    ...guardEntries(input),
    ...graphEntries(input),
    ...taintEntries(input.findings),
    ...(input.base.dependencies === undefined || input.head.dependencies === undefined
      ? []
      : dependencyEntries(input.base.dependencies, input.head.dependencies)),
  ];
  const entries: FactsDiffEntry[] = [];
  const seen = new Set<string>();
  for (const { seed, ...draft } of drafts.toSorted(compareDrafts)) {
    const id = `FD-${sha256Hex([draft.kind, draft.subject, seed ?? ''].join('\u0000')).slice(0, 10)}`;
    if (!seen.has(id)) {
      seen.add(id);
      entries.push({ id, ...draft });
    }
  }
  return {
    truncated: entries.length > MAX_ENTRIES,
    entries: entries.slice(0, MAX_ENTRIES),
  };
}

function compareDrafts(a: Draft, b: Draft): number {
  return (
    compareStrings(a.kind, b.kind) ||
    compareStrings(a.subject, b.subject) ||
    compareStrings(a.detail, b.detail)
  );
}

/** The schema's length limits, so a long path or name cannot make the result invalid. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function describeRoute(route: Pick<Route, 'method' | 'path'>): string {
  return clip(`${route.method} ${route.path}`, 1200);
}

function routeKey(route: Route): string {
  return [route.framework, route.method, route.path].join('\u0000');
}

/** The first route per key, by file and line, so duplicate registrations count once. */
function byRouteKey(routes: readonly Route[]): Map<string, Route> {
  const sorted = routes.toSorted(
    (a, b) => compareStrings(a.file, b.file) || a.startLine - b.startLine,
  );
  const map = new Map<string, Route>();
  for (const route of sorted) {
    const key = routeKey(route);
    if (!map.has(key)) {
      map.set(key, route);
    }
  }
  return map;
}

function routeEntries({ base, head }: DiffInput): Draft[] {
  const before = byRouteKey(base.routes);
  const after = byRouteKey(head.routes);
  const drafts: Draft[] = [];
  for (const [key, route] of after) {
    if (!before.has(key)) {
      drafts.push({
        kind: 'route_added',
        subject: describeRoute(route),
        detail: clip(`New ${route.method} route ${route.path} in ${route.file}.`, 2000),
        file: route.file,
        line: route.startLine,
        seed: key,
      });
    }
  }
  for (const [key, route] of before) {
    if (!after.has(key)) {
      drafts.push({
        kind: 'route_removed',
        subject: describeRoute(route),
        detail: clip(
          `${route.method} route ${route.path} is no longer in the files this change touched (it may have moved to a file that was not scanned).`,
          2000,
        ),
        file: route.file,
        line: route.startLine,
        seed: key,
      });
    }
  }
  return drafts;
}

/** The finding that reports a lost guard on `route`, if the scan raised one. */
function guardFinding(findings: readonly Finding[], route: Route): string | undefined {
  return findings.find(
    (finding) =>
      finding.kind === 'authz' &&
      finding.location.file === route.file &&
      finding.location.startLine === route.startLine &&
      finding.evidence.some((e) => e.ruleId === 'authz.guard-removed'),
  )?.fingerprint;
}

function guardEntries({ base, head, findings }: DiffInput): Draft[] {
  const drafts: Draft[] = [];
  // The comparison behind the lost-guard finding (FR-AUTH-05), reused so the two never disagree.
  for (const { route, removed } of findRemovedGuards(base.routes, head.routes)) {
    if (removed.length === 0) {
      continue;
    }
    const link = guardFinding(findings, route);
    drafts.push({
      kind: 'guard_removed',
      subject: describeRoute(route),
      detail: clip(
        `${removed.join(', ')} no longer guards ${route.method} ${route.path} (${route.file}:${String(route.startLine)}).`,
        2000,
      ),
      file: route.file,
      line: route.startLine,
      before: clip(base.routes.find((r) => sameRoute(r, route))?.guards.join(', ') ?? '', 1000),
      after: clip(route.guards.join(', '), 1000),
      ...(link === undefined ? {} : { findingFingerprint: link }),
      seed: route.group,
    });
  }
  for (const route of head.routes) {
    const was = base.routes.find((candidate) => sameRoute(candidate, route));
    if (was === undefined) {
      continue;
    }
    const added = route.guards.filter((guard) => !was.guards.includes(guard));
    if (added.length > 0) {
      drafts.push({
        kind: 'guard_added',
        subject: describeRoute(route),
        detail: clip(`${added.join(', ')} now guards ${route.method} ${route.path}.`, 2000),
        file: route.file,
        line: route.startLine,
        before: clip(was.guards.join(', '), 1000),
        after: clip(route.guards.join(', '), 1000),
        seed: route.group,
      });
    }
    if (route.public && !was.public) {
      const link = guardFinding(findings, route);
      drafts.push({
        kind: 'route_made_public',
        subject: describeRoute(route),
        detail: clip(
          `${route.method} ${route.path} is now marked public (${route.file}:${String(route.startLine)}).`,
          2000,
        ),
        file: route.file,
        line: route.startLine,
        ...(link === undefined ? {} : { findingFingerprint: link }),
        seed: route.group,
      });
    }
  }
  return drafts;
}

function functionKey(fn: FunctionFact): string {
  return `${fn.file}\u0000${fn.name}`;
}

/** Functions by file and name; a key that two functions share is left out as ambiguous. */
function uniqueFunctions(functions: readonly FunctionFact[]): Map<string, FunctionFact> {
  const map = new Map<string, FunctionFact>();
  const ambiguous = new Set<string>();
  for (const fn of functions) {
    const key = functionKey(fn);
    if (map.has(key)) {
      ambiguous.add(key);
    }
    map.set(key, fn);
  }
  for (const key of ambiguous) {
    map.delete(key);
  }
  return map;
}

/** For every function a route reaches, the first route (in entry order) that does. */
export function reachedFrom(graph: NonNullable<DiffSide['callGraph']>): Map<string, EntryPoint> {
  const callees = new Map<string, string[]>();
  for (const call of graph.calls) {
    callees.set(call.from, [...(callees.get(call.from) ?? []), call.to]);
  }
  const reached = new Map<string, EntryPoint>();
  const entries = graph.entries.toSorted(
    (a, b) =>
      compareStrings(a.method, b.method) ||
      compareStrings(a.path, b.path) ||
      compareStrings(a.function, b.function),
  );
  for (const entry of entries) {
    let frontier = [entry.function];
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const id of frontier) {
        if (!reached.has(id)) {
          reached.set(id, entry);
          next.push(...(callees.get(id) ?? []));
        }
      }
      frontier = next;
    }
  }
  return reached;
}

function graphEntries({ base, head }: DiffInput): Draft[] {
  if (base.callGraph === undefined || head.callGraph === undefined) {
    return [];
  }
  const before = uniqueFunctions(base.callGraph.functions);
  const after = uniqueFunctions(head.callGraph.functions);
  const baseReach = reachedFrom(base.callGraph);
  const headReach = reachedFrom(head.callGraph);
  // Counts of callers are only comparable when neither graph was cut.
  const comparable = !base.callGraph.truncated && !head.callGraph.truncated;
  // Callers are counted in shipped code only, so a new test does not make a function "busier".
  const baseCallers = shippedCallers(base.callGraph.functions, base.callGraph.calls);
  const headCallers = shippedCallers(head.callGraph.functions, head.callGraph.calls);
  const drafts: Draft[] = [];
  for (const [key, fn] of after) {
    const was = before.get(key);
    // What a test helper looks like is not a fact about the application.
    if (was === undefined || isHygienePath(fn.file)) {
      continue;
    }
    const via = headReach.get(fn.id);
    if (via !== undefined && !baseReach.has(was.id)) {
      drafts.push({
        kind: 'newly_reachable',
        subject: clip(`${fn.name} in ${fn.file}`, 1200),
        detail: clip(
          `${fn.name} (${fn.file}:${String(fn.startLine)}) is now reached from ${via.method} ${via.path}. The call graph did not show a route reaching it before this change; that means not proven, not that it was unreachable.`,
          2000,
        ),
        file: fn.file,
        line: fn.startLine,
        seed: key,
      });
    }
    if (comparable) {
      const oldCount = baseCallers.get(was.id)?.size ?? 0;
      const now = headCallers.get(fn.id)?.size ?? 0;
      if (oldCount !== now) {
        drafts.push({
          kind: 'callers_changed',
          subject: clip(`${fn.name} in ${fn.file}`, 1200),
          detail: clip(
            `${fn.name} (${fn.file}:${String(fn.startLine)}) has ${String(now)} caller${now === 1 ? '' : 's'} instead of ${String(oldCount)} (callers in the files this change touched).`,
            2000,
          ),
          file: fn.file,
          line: fn.startLine,
          before: String(oldCount),
          after: String(now),
          seed: key,
        });
      }
    }
    if (
      was.params !== undefined &&
      fn.params !== undefined &&
      was.params.join('\u0000') !== fn.params.join('\u0000')
    ) {
      drafts.push({
        kind: 'signature_changed',
        subject: clip(`${fn.name} in ${fn.file}`, 1200),
        detail: clip(
          `Parameters of ${fn.name} (${fn.file}:${String(fn.startLine)}) changed from (${was.params.join(', ')}) to (${fn.params.join(', ')}).`,
          2000,
        ),
        file: fn.file,
        line: fn.startLine,
        before: clip(was.params.join(', '), 1000),
        after: clip(fn.params.join(', '), 1000),
        seed: key,
      });
    }
  }
  return drafts;
}

function taintEntries(findings: readonly Finding[]): Draft[] {
  const drafts: Draft[] = [];
  for (const finding of findings) {
    const path = finding.path ?? [];
    if (finding.status !== 'new' || path.length === 0) {
      continue;
    }
    const steps = path
      .map((step) => `${step.location.file}:${String(step.location.startLine)}`)
      .join(' → ');
    drafts.push({
      kind: 'taint_path_added',
      subject: clip(
        `${finding.title} at ${finding.location.file}:${String(finding.location.startLine)}`,
        1200,
      ),
      detail: clip(`A new path from input to a dangerous call: ${steps}.`, 2000),
      file: finding.location.file,
      line: finding.location.startLine,
      findingFingerprint: finding.fingerprint,
      seed: finding.fingerprint,
    });
  }
  return drafts;
}

function packageKey(dep: DependencyFact): string {
  return `${dep.ecosystem}\u0000${dep.name}`;
}

function groupPackages(deps: readonly DependencyFact[]): Map<string, DependencyFact[]> {
  const map = new Map<string, DependencyFact[]>();
  for (const dep of deps) {
    map.set(packageKey(dep), [...(map.get(packageKey(dep)) ?? []), dep]);
  }
  return map;
}

function describePackage(dep: DependencyFact): string {
  return `${dep.direct ? 'direct' : 'indirect'}, ${dep.scope === 'dev' ? 'development only' : dep.scope === 'prod' ? 'production' : 'scope unknown'}`;
}

function versionsOf(deps: readonly DependencyFact[]): string[] {
  return deps.map((d) => d.version).toSorted(compareStrings);
}

function dependencyEntries(
  base: readonly DependencyFact[],
  head: readonly DependencyFact[],
): Draft[] {
  const before = groupPackages(base);
  const after = groupPackages(head);
  const drafts: Draft[] = [];
  const subject = (dep: DependencyFact): string => clip(`${dep.name} (${dep.ecosystem})`, 1200);
  for (const [key, deps] of after) {
    const was = before.get(key);
    const first = deps[0];
    if (first === undefined) {
      continue;
    }
    if (was === undefined) {
      const versions = versionsOf(deps);
      drafts.push({
        kind: 'dependency_added',
        subject: subject(first),
        detail: clip(
          `${first.name} ${versions.join(', ')} added (${describePackage(first)}).`,
          2000,
        ),
        after: clip(versions.join(', '), 1000),
        seed: key,
      });
      continue;
    }
    const oldVersions = versionsOf(was);
    const newVersions = versionsOf(deps);
    const gone = oldVersions.filter((v) => !newVersions.includes(v));
    const came = newVersions.filter((v) => !oldVersions.includes(v));
    if (gone.length > 0 || came.length > 0) {
      drafts.push({
        kind: 'dependency_version_changed',
        subject: subject(first),
        detail: clip(
          `${first.name} ${gone.join(', ') || '(none)'} → ${came.join(', ') || '(none)'} (${describePackage(first)}).`,
          2000,
        ),
        before: clip(gone.join(', '), 1000),
        after: clip(came.join(', '), 1000),
        seed: key,
      });
    }
  }
  for (const [key, deps] of before) {
    const first = deps[0];
    if (first !== undefined && !after.has(key)) {
      const versions = versionsOf(deps);
      drafts.push({
        kind: 'dependency_removed',
        subject: subject(first),
        detail: clip(
          `${first.name} ${versions.join(', ')} removed (${describePackage(first)}).`,
          2000,
        ),
        before: clip(versions.join(', '), 1000),
        seed: key,
      });
    }
  }
  return drafts;
}

export type { Kind as FactsDiffKind };
