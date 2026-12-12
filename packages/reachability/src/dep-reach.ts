import type { CallGraph, ExternalCall, FunctionFact } from '@kawal/adapter-sdk';
import { scoreRisk } from '@kawal/core';
import type { Finding, PackageAdvisory } from '@kawal/core';

import { merge, routesReaching } from './reach.ts';
import type { VulnSymbolEntry } from './vuln-symbols.ts';

/** What {@link applyDependencyReach} needs. */
export interface DependencyReachInput {
  readonly findings: readonly Finding[];
  /** The call graphs of the adapters that built one. */
  readonly graphs: readonly CallGraph[];
  /** Which functions of which packages the advisories are about. */
  readonly symbols: readonly VulnSymbolEntry[];
  /**
   * The advisories of a package, from the snapshot: those that list their own vulnerable functions
   * (Go's) count like entries of `symbols`.
   */
  readonly advisories?: (ecosystem: string, name: string) => readonly PackageAdvisory[];
  /** Recorded in the evidence, e.g. `reachability@0.1.0`. */
  readonly analyzer: string;
}

/** The most uses of a vulnerable function recorded in one finding. */
const MAX_USES = 5;

/** PEP 503 normalization, applied to every ecosystem: `PyYAML`, `pyyaml`, `py_yaml` agree. */
const normalizeName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-');

/**
 * Dependency reachability (FR-REACH-02). For an advisory with known vulnerable functions, finds
 * whether the application calls one of them, and whether a route handler can reach that call:
 * - **reachable**: a function a route handler can call uses a vulnerable function of the package.
 *   The finding is re-scored (exposure from the route's guards) and the route, the call chain,
 *   and the vulnerable call are added to its evidence.
 * - **possibly_reachable**: the application uses a vulnerable function, but no route handler is
 *   known to reach it.
 * - Otherwise **unknown**, left as it was. Never "unreachable": a transitive dependency, or code
 *   the call graph cannot follow, may still call it (FR-REACH-03). So do advisories with no entry
 *   in the symbols data.
 */
export function applyDependencyReach(input: DependencyReachInput): Finding[] {
  if (input.symbols.length === 0 && input.advisories === undefined) {
    return [...input.findings];
  }
  const { callers, entries, functions: byFile } = merge(input.graphs);
  const names = byFile.names;
  const functions = new Map<string, FunctionFact>(
    input.graphs.flatMap((g) => g.functions).map((fn) => [fn.id, fn]),
  );
  const externals = input.graphs.flatMap((g) => g.externals ?? []);
  return input.findings.map((finding) => {
    if (finding.kind !== 'dep_cve') {
      return finding;
    }
    const data = finding.evidence[0].data as { package?: unknown; ecosystem?: unknown } | undefined;
    const pkg = typeof data?.package === 'string' ? normalizeName(data.package) : undefined;
    const advisories = new Set(finding.advisories ?? []);
    if (pkg === undefined || typeof data?.package !== 'string') {
      return finding;
    }
    const known: VulnSymbolEntry[] = input.symbols.filter(
      (e) => normalizeName(e.package) === pkg && e.advisories.some((id) => advisories.has(id)),
    );
    if (typeof data.ecosystem === 'string') {
      for (const advisory of input.advisories?.(data.ecosystem, data.package) ?? []) {
        if ([advisory.id, ...advisory.aliases].some((id) => advisories.has(id))) {
          for (const listed of advisory.symbols ?? []) {
            known.push({
              advisories: [advisory.id],
              package: data.package,
              modules: [listed.path],
              symbols: listed.names,
            });
          }
        }
      }
    }
    if (known.length === 0) {
      return finding;
    }
    const uses = externals.filter((call: ExternalCall) =>
      known.some(
        (entry) =>
          entry.modules.includes(call.module) &&
          (entry.symbols.includes('*') || entry.symbols.includes(call.symbol)),
      ),
    );
    if (uses.length === 0) {
      return finding;
    }
    const reaching = uses
      .map((use) => ({ use, routes: routesReaching(use.from, callers, entries, names) }))
      .filter((item) => item.routes.length > 0);
    const routes = reaching
      .flatMap((item) => item.routes)
      .toSorted((a, b) => a.chain.length - b.chain.length)
      .slice(0, MAX_USES);
    const reached = routes.length > 0;
    const exposure = reached
      ? routes.some((r) => r.entry.guards.length === 0 && !r.entry.public)
        ? 'unauthenticated'
        : 'authenticated'
      : 'unknown';
    const reachability = reached ? 'reachable' : 'possibly_reachable';
    const baseTerm = finding.scores.inputs.base;
    const exploitTerm = finding.scores.inputs.exploit;
    const { risk, tier, terms } = scoreRisk({
      base: (typeof baseTerm === 'number' ? baseTerm : 50) / 10,
      exploitPoints: typeof exploitTerm === 'number' ? exploitTerm : 0,
      reachability,
      exposure,
    });
    return {
      ...finding,
      scores: {
        ...finding.scores,
        reachability,
        exposure,
        risk,
        inputs: { ...finding.scores.inputs, ...terms },
      },
      tier,
      evidence: [
        ...finding.evidence,
        {
          analyzer: input.analyzer,
          ruleId: 'reachability.dependency',
          data: {
            calls: uses.slice(0, MAX_USES).map((use) => {
              const at = functions.get(use.from);
              return {
                symbol: `${use.module}.${use.symbol}`,
                in: at?.name ?? use.from,
                file: at?.file ?? '',
                line: at?.startLine ?? 0,
              };
            }),
            routes: routes.map((r) => ({
              route: `${r.entry.method} ${r.entry.path}`.slice(0, 300),
              guards: [...r.entry.guards],
              chain: r.chain,
            })),
          },
        },
      ],
    };
  });
}
