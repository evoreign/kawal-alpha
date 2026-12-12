import type { ResolvedDependency, VersionOrder } from '@kawal/adapter-sdk';
import { isAffected } from '@kawal/advisories';
import type { AdvisoryIndex, PackageAdvisory } from '@kawal/advisories';
import {
  compareStrings,
  computeFingerprint,
  computeLegacyDependencyFingerprint,
  cvss31BaseScore,
  scoreRisk,
} from '@kawal/core';
import type { Finding } from '@kawal/core';

/** What one adapter contributes to dependency matching. */
export interface DependencyScanInput {
  /** The adapter that resolved the dependencies, e.g. `js-ts`; recorded as the finding's language. */
  readonly adapterId: string;
  readonly coverageTier: Finding['coverageTier'];
  readonly dependencies: readonly ResolvedDependency[];
  readonly index: AdvisoryIndex;
  /** The adapter's order for `ECOSYSTEM` advisory ranges (e.g. PEP 440). */
  readonly versionOrder?: (ecosystem: string) => VersionOrder | undefined;
  /** Recorded in each finding's evidence, e.g. `sca@0.0.0`. */
  readonly analyzer: string;
}

/**
 * Severity on CVSS's 0–10 scale when an advisory has no CVSS v3 vector (ARCHITECTURE §6): the
 * source database's rating, else a middle value. The choice is recorded in the score inputs.
 */
const LEVEL_BASE: Readonly<Record<string, number>> = {
  low: 3,
  moderate: 5,
  high: 7.5,
  critical: 9.5,
};
const DEFAULT_BASE = 5;

/**
 * Matches resolved dependencies against the advisory snapshot (FR-SCA-02) and returns scored,
 * schema-shaped findings, sorted by fingerprint. Advisories that describe the same issue (they
 * share an ID or alias, e.g. a GHSA and a PYSEC entry for one CVE) become one finding. A package
 * reported at several places (two lockfile entries) becomes one finding at the best location,
 * direct declarations first, with the others listed in the evidence. Reachability is "unknown"
 * until the call graph exists (M2), which the score reflects.
 */
export function findDependencyVulnerabilities(input: DependencyScanInput): Finding[] {
  const byFingerprint = new Map<
    string,
    { finding: Finding; direct: boolean; locations: Finding['location'][] }
  >();
  for (const dependency of input.dependencies) {
    const order = input.versionOrder?.(dependency.ecosystem);
    const affecting = input.index
      .lookup(dependency.ecosystem, dependency.name)
      .filter((advisory) => isAffected(advisory, dependency.version, order));
    for (const group of groupByAlias(affecting)) {
      const finding = toFinding(input, dependency, group, order);
      const existing = byFingerprint.get(finding.fingerprint);
      if (existing === undefined) {
        byFingerprint.set(finding.fingerprint, {
          finding,
          direct: dependency.direct,
          locations: [finding.location],
        });
      } else {
        existing.locations.push(finding.location);
        // The reported one is a direct declaration if there is one, then the smallest file and
        // line: the same whatever order the dependencies came in.
        if (
          reportsBefore(
            dependency.direct,
            finding.location,
            existing.direct,
            existing.finding.location,
          )
        ) {
          existing.finding = finding;
          existing.direct = dependency.direct;
        }
      }
    }
  }
  return [...byFingerprint.values()]
    .map(({ finding, locations }) => withOtherLocations(finding, locations))
    .toSorted((a, b) => compareStrings(a.fingerprint, b.fingerprint));
}

/** Whether location `a` should be reported instead of `b`: direct first, then file, then line. */
function reportsBefore(
  aDirect: boolean,
  a: Finding['location'],
  bDirect: boolean,
  b: Finding['location'],
): boolean {
  if (aDirect !== bDirect) {
    return aDirect;
  }
  const byFile = compareStrings(a.file, b.file);
  return byFile !== 0 ? byFile < 0 : a.startLine < b.startLine;
}

/** Groups advisories that share any ID or alias (union-find), each group sorted by ID. */
function groupByAlias(advisories: readonly PackageAdvisory[]): PackageAdvisory[][] {
  const parent = advisories.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      i = parent[i] ?? i;
    }
    return i;
  };
  const owner = new Map<string, number>();
  for (const [i, advisory] of advisories.entries()) {
    for (const id of [advisory.id, ...advisory.aliases]) {
      const j = owner.get(id);
      if (j === undefined) {
        owner.set(id, i);
      } else {
        parent[find(i)] = find(j);
      }
    }
  }
  const groups = new Map<number, PackageAdvisory[]>();
  for (const [i, advisory] of advisories.entries()) {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), advisory]);
  }
  return [...groups.values()].map((group) => group.toSorted((a, b) => compareStrings(a.id, b.id)));
}

function toFinding(
  input: DependencyScanInput,
  dependency: ResolvedDependency,
  group: readonly PackageAdvisory[],
  order: VersionOrder | undefined,
): Finding {
  const ids = [...new Set(group.flatMap((a) => [a.id, ...a.aliases]))].toSorted(compareStrings);
  // The CVE is the most widely shared name for an issue; otherwise the first ID.
  const canonical = ids.find((id) => id.startsWith('CVE-')) ?? ids[0] ?? 'unknown';
  const severity = pickSeverity(group);
  const exploits = exploitSignals(input.index, ids);
  const { risk, tier, terms } = scoreRisk({
    base: severity.base,
    ...exploits,
    reachability: 'unknown',
    // Only development dependencies lead to it: it is not shipped, so it is not exposed.
    ...(dependency.scope === 'dev' ? { exposure: 'internal' as const } : {}),
  });
  const fingerprint = computeFingerprint({
    kind: 'dep_cve',
    ecosystem: dependency.ecosystem,
    packageName: dependency.name,
    advisoryId: canonical,
    // I1: the file that declares the package, so two lockfiles are two findings.
    manifest: dependency.location.file,
  });
  // The version-1 fingerprint (no manifest): ignores and comments recorded under it carry over.
  const legacyFingerprint = computeLegacyDependencyFingerprint({
    ecosystem: dependency.ecosystem,
    packageName: dependency.name,
    advisoryId: canonical,
  });
  const summary = group.find((a) => a.summary !== '')?.summary ?? canonical;
  const fixedIn = fixedVersions(group, dependency.version, order);
  return {
    id: `dep-${fingerprint.slice(0, 16)}`,
    fingerprint,
    kind: 'dep_cve',
    language: input.adapterId,
    ecosystem: dependency.ecosystem,
    coverageTier: input.coverageTier,
    title: `${dependency.name} ${dependency.version}: ${summary}`,
    cwe: [...new Set(group.flatMap((a) => a.cwes))].toSorted(compareStrings),
    advisories: ids,
    location: { ...dependency.location },
    evidence: [
      {
        analyzer: input.analyzer,
        ruleId: canonical,
        data: {
          package: dependency.name,
          version: dependency.version,
          ecosystem: dependency.ecosystem,
          direct: dependency.direct,
          ...(dependency.scope === undefined ? {} : { scope: dependency.scope }),
          ...(dependency.via === undefined ? {} : { via: [...dependency.via] }),
          fixedIn,
          advisorySnapshot: input.index.snapshotId,
          legacyFingerprint,
        },
      },
    ],
    scores: {
      ...(severity.cvss === undefined ? {} : { cvss: severity.cvss }),
      ...exploits,
      reachability: 'unknown',
      exposure: dependency.scope === 'dev' ? 'internal' : 'unknown',
      risk,
      inputs: { ...terms, severitySource: severity.source },
    },
    decisions: [],
    tier,
    // A local full scan has no pull request: everything found is already in the code.
    status: 'baseline',
    introducedBy: 'base',
  };
}

/**
 * KEV and EPSS for an issue (FR-PRIO-04), from every CVE among its IDs: in KEV if any CVE is, and
 * the highest EPSS score. Nothing when the snapshot has no exploit data, so an old snapshot doesn't
 * claim `kev: false`.
 */
function exploitSignals(
  index: AdvisoryIndex,
  ids: readonly string[],
): { kev?: boolean; epss?: number } {
  let kev: boolean | undefined;
  let epss: number | undefined;
  for (const id of ids.filter((candidate) => candidate.startsWith('CVE-'))) {
    const signals = index.exploits(id);
    if (signals === undefined) {
      return {};
    }
    kev = kev === true || signals.kev;
    if (signals.epss !== undefined) {
      epss = Math.max(epss ?? 0, signals.epss);
    }
  }
  return { ...(kev === undefined ? {} : { kev }), ...(epss === undefined ? {} : { epss }) };
}

/** The highest CVSS v3 base score in the group, else the highest source rating, else a default. */
function pickSeverity(group: readonly PackageAdvisory[]): {
  base: number;
  source: string;
  cvss?: NonNullable<Finding['scores']['cvss']>;
} {
  let best:
    { base: number; source: string; cvss?: NonNullable<Finding['scores']['cvss']> } | undefined;
  for (const advisory of group) {
    const vector = advisory.severity.cvss;
    const base = vector?.version === '3.1' ? cvss31BaseScore(vector.vector) : undefined;
    // Advisory data is external: only a finite score on the 0–10 scale is used.
    if (
      vector !== undefined &&
      base !== undefined &&
      Number.isFinite(base) &&
      base >= 0 &&
      base <= 10 &&
      (best?.cvss === undefined || base > best.base)
    ) {
      best = {
        base,
        source: `cvss:${advisory.id}`,
        cvss: { version: '3.1', vector: vector.vector, base },
      };
    }
  }
  if (best !== undefined) {
    return best;
  }
  const levels = group.flatMap((a) => (a.severity.level === undefined ? [] : [a.severity.level]));
  const level = levels.toSorted((a, b) => (LEVEL_BASE[b] ?? 0) - (LEVEL_BASE[a] ?? 0))[0];
  return level === undefined
    ? { base: DEFAULT_BASE, source: 'default' }
    : { base: LEVEL_BASE[level] ?? DEFAULT_BASE, source: `level:${level}` };
}

/** Versions that fix the issue and are newer than the installed one, ascending when orderable. */
function fixedVersions(
  group: readonly PackageAdvisory[],
  installed: string,
  order: VersionOrder | undefined,
): string[] {
  const fixed = new Set<string>();
  for (const advisory of group) {
    for (const range of advisory.ranges) {
      for (const event of range.events) {
        if ('fixed' in event) {
          fixed.add(event.fixed);
        }
      }
    }
  }
  const compare = order ?? defaultOrder;
  return [...fixed]
    .filter((version) => (compare(version, installed) ?? 1) > 0)
    .toSorted((a, b) => compare(a, b) ?? compareStrings(a, b));
}

function defaultOrder(a: string, b: string): number | undefined {
  const parse = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number);
  const x = parse(a);
  const y = parse(b);
  if (x === undefined || y === undefined) {
    return undefined;
  }
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) {
      return Math.sign(d);
    }
  }
  return 0;
}

function withOtherLocations(finding: Finding, locations: readonly Finding['location'][]): Finding {
  const key = (l: Finding['location']) => `${l.file}:${String(l.startLine)}`;
  const others = [...new Set(locations.map(key))]
    .filter((k) => k !== key(finding.location))
    .toSorted(compareStrings);
  if (others.length === 0) {
    return finding;
  }
  const [first, ...rest] = finding.evidence;
  return {
    ...finding,
    evidence: [{ ...first, data: { ...first.data, otherLocations: others } }, ...rest],
  };
}
