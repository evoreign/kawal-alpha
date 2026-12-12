import { selectAdapters } from '@kawal/adapter-host';
import { claimedTier } from '@kawal/adapter-sdk';
import type {
  CallGraph,
  FunctionFact,
  LanguageAdapter,
  ResolvedDependency,
  Route,
} from '@kawal/adapter-sdk';
import type { AdvisoryIndex } from '@kawal/advisories';
import { routeFindingsWithOrigin } from '@kawal/authz';
import { diffFacts } from '@kawal/facts-diff';
import { buildRepoMap } from '@kawal/repo-map';
import { rankChange } from '@kawal/risk';
import type { DiffSide } from '@kawal/facts-diff';
import { applyDependencyReach, applyReachability, summarizeCallGraph } from '@kawal/reachability';
import {
  analyzerOfKind,
  applyGate,
  compareStrings,
  filterPaths,
  fingerprintAliases,
  hashConfig,
  KawalError,
  validateScanResult,
  whitespaceNormalizer,
} from '@kawal/core';
import type { GraphSummary, VulnSymbolEntry } from '@kawal/reachability';
import type {
  DependencyFact,
  Finding,
  KawalConfig,
  LineRange,
  ScanAnalyzerInfo,
  ScanResult,
} from '@kawal/core';
import { findDependencyVulnerabilities } from '@kawal/sca';

/**
 * The structure of the whole repository at the head (ADR-019 step 2): every route and call graph
 * of every file in scope, not only of the files a change touched. Built by `buildStructure`.
 */
export interface RepositoryMap {
  /** Sorted by file, line, then method. */
  readonly routes: readonly Route[];
  /** One graph per adapter that builds one, in adapter order. */
  readonly graphs: readonly CallGraph[];
}

/** Everything a scan needs. The caller (CLI or runner) gathers it; the scan itself does no I/O. */
export interface ScanInput {
  /** Every file in the snapshot, as repository-relative POSIX paths. */
  readonly files: readonly string[];
  readonly config: KawalConfig;
  /** Repository-relative path of the config file, or null when defaults are used. */
  readonly configSource: string | null;
  readonly adapters: readonly LanguageAdapter[];
  readonly kawalVersion: string;
  /** Reads a file of the snapshot (UTF-8). Adapters only get files they own. */
  readonly readText?: (path: string) => Promise<string>;
  /** The advisory snapshot. Without it, dependency matching is skipped and recorded as such. */
  readonly advisories?: AdvisoryIndex;
  /** Language-neutral analyzers the caller provides, such as secrets. */
  readonly analyzers?: readonly ScanAnalyzer[];
  /**
   * Set when `files` are only the files a change touched (FR-COST-01): findings whose fingerprint
   * is in `baseline` (found in the same files at the merge base) are `baseline`, all others
   * `new`, before the gate runs, so gate rules can use `new`.
   */
  readonly delta?: ScanDelta;
  /**
   * The `delta` of a change scan whose merge-base run is still going (NFR-04). The analyzers start
   * at once, and the delta is awaited only where it is read: the access-control check's base
   * routes, the finding statuses and the facts diff. The result is the one `delta` would give.
   * Set this or `delta`, not both.
   */
  readonly deltaLater?: Promise<ScanDelta>;
  /**
   * Fingerprints a maintainer marked as false positives (FR-PR-10). These findings stay in the
   * result as `ignored` with tier `info`, after the gate, so they never block.
   */
  readonly ignored?: readonly string[];
  /**
   * In a scan of a change: unchanged files of the snapshot that dependency providers may also read,
   * so a project whose lockfile alone changed is still resolved (FR-SCA-04). Each provider gets
   * those its `companions` names for its changed files; no other analyzer sees them.
   */
  readonly dependencyContext?: readonly string[];
  /**
   * In a scan of a change: changed files inside a folder of installed dependencies, as the caller
   * found them. For the record only: no analyzer reads them, and they are listed in `notAnalyzed`
   * as `vendored`. `paths` still applies.
   */
  readonly vendoredFiles?: readonly string[];
  /**
   * Which functions of which packages advisories are about (FR-REACH-02). With them, a dependency
   * finding whose vulnerable function the application calls is scored for whether a route handler
   * reaches it.
   */
  readonly vulnSymbols?: readonly VulnSymbolEntry[];
  /**
   * The whole repository's routes and call graphs (ADR-019 step 2), in a scan of a change. With
   * it, reachability and the missing-guard check see code outside the changed files, and what the
   * merge base already had is composed from this map and `delta.baseRoutes`. Findings are still
   * reported only for `files`, and the facts diff still compares the changed files on both sides.
   */
  readonly repository?: RepositoryMap;
}

/**
 * Set when `files` are only the files a change touched (FR-COST-01): findings whose fingerprint
 * is in `baseline` (found in the same files at the merge base) are `baseline`, all others `new`,
 * before the gate runs, so gate rules can use `new`.
 */
export interface ScanDelta {
  readonly mergeBase: string;
  readonly baseline: readonly string[];
  /**
   * Analyzers (ids) that failed in the base run (B11): what they found at the merge base is
   * unknown, so their findings here are `baseline`, not `new`. Better to show an old finding as
   * "already there" than to block a pull request on something it may not have introduced.
   */
  readonly baselineUnknown?: readonly string[];
  /**
   * I3: files renamed in the change, with the base findings of the old path (their rename key and
   * fingerprint). A finding at the new path with the same kind of key is the same finding moved:
   * it is `baseline`, with `renamedFrom` in its evidence.
   */
  readonly moves?: readonly {
    readonly from: string;
    readonly to: string;
    readonly renameKey: string;
    readonly fingerprint: string;
  }[];
  /** The routes of the changed files at the merge base (FR-AUTH-05). */
  readonly baseRoutes?: readonly Route[];
  /**
   * The lines of each file the change touched (FR-RISK-03). A file that is not listed counts as
   * changed throughout; when this is missing, every function in the files counts as changed.
   */
  readonly changedLines?: Readonly<Record<string, readonly (readonly [number, number])[]>>;
  /**
   * The rest of what the base scan of those files found, for the facts diff (FR-DIFF-01). A part
   * that is missing is not compared.
   */
  readonly baseFacts?: {
    readonly callGraph?: DiffSide['callGraph'];
    readonly dependencies?: readonly DependencyFact[];
  };
}

/**
 * A language-neutral analyzer (ARCHITECTURE §8) that works on the files in scope, such as secrets.
 * It does its own I/O, so the caller builds it; the scan runs it and records how it went.
 */
export type ScanAnalyzer = {
  /** Recorded in the result, e.g. `secrets`. */
  readonly id: string;
  /** The tool behind it, e.g. `gitleaks`. */
  readonly tool?: string;
  /**
   * Reads every file in scope, including the minified bundles the code checks leave out: its
   * `context.files` holds them too, and its findings there are kept. Files in `vendoredFiles` are
   * read by no analyzer.
   */
  readonly everyFile?: boolean;
} & (
  | {
      /**
       * Analyzes the files in scope. If it throws, the analyzer is recorded as `failed` and the
       * scan goes on (NFR-08). Findings outside the files in scope are dropped.
       */
      readonly run: (context: AnalyzerContext) => Promise<AnalyzerOutput>;
    }
  | {
      /** Why the analyzer can't run here; it is recorded as `skipped`. */
      readonly unavailable: string;
    }
);

/** What an analyzer gets from the scan. */
export interface AnalyzerContext {
  /** The files in scope, as repository-relative POSIX paths. */
  readonly files: readonly string[];
  /**
   * Normalized code of lines of a file in scope, for fingerprints (ARCHITECTURE §4.4): by the
   * adapter that owns the file, or by core's whitespace normalizer when no adapter does.
   */
  readonly normalize: (file: string, range: LineRange) => Promise<string>;
  /** The adapter that owns a file, with its claimed coverage tier; undefined when none does. */
  readonly ownerOf: (file: string) => FileOwner | undefined;
  /**
   * The call graph of the files in scope (built once, on first use): its functions and the calls
   * between them, for analyzers that follow values across functions. Undefined when no adapter
   * builds one or building failed.
   */
  readonly callGraph?: () => Promise<AnalyzerCallGraph | undefined>;
}

/** The parts of the call graph analyzers may use. */
export interface AnalyzerCallGraph {
  readonly functions: readonly FunctionFact[];
  readonly calls: readonly { readonly from: string; readonly to: string }[];
}

/** The adapter that owns a file. */
export interface FileOwner {
  readonly adapterId: string;
  readonly coverageTier: 1 | 2 | 3;
}

/** What an analyzer found, with the versions of its tool and rule set when known. */
export interface AnalyzerOutput {
  readonly findings: readonly Finding[];
  readonly version?: string;
  /** SHA-256 (hex) of the rules it ran (FR-UX-11). */
  readonly ruleset?: string;
  /**
   * Set when the analyzer finished but part of its work failed (such as the cross-file pass of the
   * taint rules): its findings are kept, and it is recorded as `failed` with this reason, so a
   * finding that is missing is not taken for fixed.
   */
  readonly incomplete?: string;
  /**
   * Files the analyzer was given and did not read because of their size, as repository paths.
   * The analyzer stays `ok`; the result lists them in `notAnalyzed` as `too-large`.
   */
  readonly unread?: readonly string[];
}

/**
 * Minified bundles are build output, never the repository's own code: a rule matches their
 * compressed text and reports nonsense. The code checks never see them, whatever `paths` says;
 * analyzers that read every file do (`paths` still applies), and the result lists them.
 */
export const GENERATED_FILES = ['**/*.min.js', '**/*.min.mjs', '**/*.min.cjs'];

/** How many left-out files `notAnalyzed` lists; the rest are only counted. */
const MAX_NOT_ANALYZED = 100;
const BACKSLASH = String.fromCharCode(92);

interface LeftOut {
  readonly path: string;
  readonly reason: 'generated' | 'vendored' | 'too-large';
}

/**
 * The changed files in scope that the code checks don't read, sorted by path: generated files
 * (built-in patterns; analyzers that read every file still get them) and the caller's vendored
 * files (no analyzer gets them). `paths` applies to both.
 */
function leftOutFiles(input: ScanInput, codeFiles: readonly string[]): LeftOut[] {
  const { include, exclude } = input.config.paths ?? {};
  const code = new Set(codeFiles);
  const vendored = new Set(filterPaths(input.vendoredFiles ?? [], include, exclude));
  const all = new Set([...filterPaths(input.files, include, exclude), ...vendored]);
  return [...all]
    .filter((path) => !code.has(path))
    .toSorted()
    .map((path) => ({ path, reason: vendored.has(path) ? 'vendored' : 'generated' }));
}

/** The `notAnalyzed` property, or nothing. A path the schema would refuse is counted, not listed. */
function notAnalyzedOf(leftOut: readonly LeftOut[]): Pick<ScanResult, 'notAnalyzed'> {
  if (leftOut.length === 0) {
    return {};
  }
  const listable = leftOut.filter(
    ({ path }) => path !== '' && path.length <= 1024 && !path.includes(BACKSLASH),
  );
  const count = (reason: LeftOut['reason']) =>
    leftOut.filter((entry) => entry.reason === reason).length;
  const [generated, vendored, tooLarge] = [
    count('generated'),
    count('vendored'),
    count('too-large'),
  ];
  return {
    notAnalyzed: {
      counts: {
        ...(generated === 0 ? {} : { generated }),
        ...(vendored === 0 ? {} : { vendored }),
        ...(tooLarge === 0 ? {} : { 'too-large': tooLarge }),
      },
      files: listable.slice(0, MAX_NOT_ANALYZED),
    },
  };
}

/**
 * Runs the analyze stage on a snapshot and returns a schema-valid, deterministic result
 * (ARCHITECTURE §2, §4.3): files in scope after `paths`, the adapters that own them with their
 * claimed tiers, the findings, and what was checked (`analyzers`, sorted by id). M1 analyzers:
 * dependency vulnerabilities (adapters resolve packages, `@kawal/sca` matches them against the
 * advisory snapshot) and the caller's language-neutral analyzers. The fetch and resolve stages are
 * the caller's job until the `fetch` package exists.
 */
export async function runScan(input: ScanInput): Promise<ScanResult> {
  const ids = ['dependencies', ...(input.analyzers ?? []).map((analyzer) => analyzer.id)];
  if (new Set(ids).size !== ids.length) {
    throw new KawalError('SCAN_INPUT_INVALID', `Analyzer ids must be unique: ${ids.join(', ')}.`);
  }
  const { include, exclude } = input.config.paths ?? {};
  const files = filterPaths(input.files, include, [...GENERATED_FILES, ...(exclude ?? [])]);
  const leftOut = leftOutFiles(input, files);
  const selected = await selectAdapters(input.adapters, { files });
  const findings: Finding[] = [];
  const { advisories, readText } = input;
  // Dependency matching needs both the snapshot and a way to read manifests.
  const matching = advisories !== undefined && readText !== undefined;
  let resolvedAny = false;
  const dependencyContext = filterPaths(
    input.dependencyContext ?? [],
    input.config.paths?.include,
    [...GENERATED_FILES, ...(input.config.paths?.exclude ?? [])],
  );
  const packages: DependencyFact[] = [];
  if (matching) {
    for (const { adapter, detection } of selected) {
      const provider = adapter.dependencies;
      if (provider === undefined) {
        continue;
      }
      // A project's unchanged manifest or lockfile counts as its own: findings may point at it.
      const companions =
        dependencyContext.length === 0
          ? []
          : (provider.companions?.(detection.files, dependencyContext) ?? []);
      const known = new Set(dependencyContext);
      const readable = [
        ...new Set([...detection.files, ...companions.filter((file) => known.has(file))]),
      ].toSorted(compareStrings);
      const owned = new Set(readable);
      const resolved = await provider.resolve({
        files: readable,
        readText: (path) =>
          owned.has(path)
            ? readText(path)
            : Promise.reject(
                new KawalError(
                  'SCAN_FILE_DENIED',
                  `Adapter "${adapter.id}" may not read "${path}".`,
                ),
              ),
      });
      resolvedAny ||= resolved.length > 0;
      const plausible = resolved.filter((dependency) => isPlausible(dependency, owned));
      packages.push(...plausible.map(dependencyFact));
      findings.push(
        ...findDependencyVulnerabilities({
          adapterId: adapter.id,
          coverageTier: claimedTier(adapter.coverage()),
          dependencies: plausible,
          index: advisories,
          versionOrder: (ecosystem) => provider.versionOrder?.(ecosystem),
          analyzer: `sca@${input.kawalVersion}`,
        }),
      );
    }
  }
  const analyzers: ScanAnalyzerInfo[] = [
    // A change that touches no manifest or lockfile needs no dependency check (FR-SCA-04).
    matching && (input.delta !== undefined || input.deltaLater !== undefined) && !resolvedAny
      ? {
          id: 'dependencies',
          tool: 'osv',
          status: 'skipped',
          reason: 'no manifest or lockfile changed',
        }
      : matching
        ? { id: 'dependencies', tool: 'osv', status: 'ran' }
        : {
            id: 'dependencies',
            tool: 'osv',
            status: 'skipped',
            reason: advisories === undefined ? 'no advisory snapshot' : 'files could not be read',
          },
  ];
  const inScope = new Set(files);
  const baseContext = analyzerContext(files, selected, readText);
  // Analyzers that read every file also see the generated files (never the adapters or the graph).
  // Vendored files go to no analyzer.
  const wideFiles = [
    ...files,
    ...leftOut.filter((entry) => entry.reason === 'generated').map((entry) => entry.path),
  ].toSorted();
  const wideScope = new Set(wideFiles);
  // With the delta still to come, the routes are read now (the call graph needs them) and checked
  // once it is there; their findings go where they would have gone, before the analyzers'.
  const extracted = await extractRoutes(selected, baseContext, readText);
  const routesAt = findings.length;
  let routeCheck =
    input.deltaLater === undefined
      ? await checkRoutes(extracted, baseContext, input, input.delta, findings)
      : undefined;
  if (routeCheck !== undefined) {
    analyzers.push(...routeCheck.analyzers);
  }
  const graphRoutes =
    routeCheck?.routes ?? (extracted.kind === 'read' ? sortedRoutes(extracted.routes) : []);
  // The call graph is built once, when the first analyzer or the reachability step asks.
  let graphs: Promise<CallGraph[]> | undefined;
  const getGraphs = (): Promise<CallGraph[]> => {
    graphs ??= buildGraphs(selected, baseContext, readText, graphRoutes);
    return graphs;
  };
  const context: AnalyzerContext = {
    ...baseContext,
    callGraph: async () => {
      try {
        const built = await getGraphs();
        return built.length === 0
          ? undefined
          : {
              functions: built.flatMap((graph) => graph.functions),
              calls: built.flatMap((graph) => graph.calls),
            };
      } catch {
        return undefined;
      }
    },
  };
  const wideContext: AnalyzerContext = {
    ...context,
    ...analyzerContext(wideFiles, selected, readText),
  };
  // Files an analyzer was given and could not read for their size (`unread`), by path.
  const unread = new Set<string>();
  for (const analyzer of input.analyzers ?? []) {
    const info = {
      id: analyzer.id,
      ...(analyzer.tool === undefined ? {} : { tool: analyzer.tool }),
    };
    if (!('run' in analyzer)) {
      analyzers.push({ ...info, status: 'skipped', reason: analyzer.unavailable });
      continue;
    }
    try {
      const wide = analyzer.everyFile === true;
      const output = await analyzer.run(wide ? wideContext : context);
      checkOutput(analyzer.id, output);
      const allowed = wide ? wideScope : inScope;
      findings.push(...output.findings.filter((finding) => allowed.has(finding.location.file)));
      for (const file of output.unread ?? []) {
        if (allowed.has(file)) {
          unread.add(file);
        }
      }
      analyzers.push({
        ...info,
        ...(output.version === undefined ? {} : { version: output.version }),
        ...(output.ruleset === undefined ? {} : { ruleset: output.ruleset }),
        ...(output.incomplete === undefined
          ? { status: 'ran' }
          : { status: 'failed', reason: output.incomplete }),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      analyzers.push({
        ...info,
        status: 'failed',
        reason: reason === '' ? 'unknown error' : reason,
      });
    }
  }
  const delta = input.deltaLater === undefined ? input.delta : await input.deltaLater;
  if (routeCheck === undefined) {
    const routeFindings: Finding[] = [];
    routeCheck = await checkRoutes(extracted, baseContext, input, delta, routeFindings);
    findings.splice(routesAt, 0, ...routeFindings);
    analyzers.push(...routeCheck.analyzers);
  }
  const preexisting = routeCheck.preexisting;
  // Code findings in functions that route handlers can reach are scored for it (FR-REACH-01).
  const reached = await checkReachability(selected, context, readText, input, getGraphs, findings);
  analyzers.push(...reached.analyzers);

  const finalFindings = uniqueByFingerprint(
    withIgnores(
      applyGate(withStatus(reached.findings, delta, preexisting), input.config),
      input.ignored,
    ),
  );
  const result: ScanResult = {
    schemaVersion: 1,
    kawalVersion: input.kawalVersion,
    config: { source: input.configSource, hash: hashConfig(input.config) },
    // Recorded only when matching ran: a result must not claim a snapshot it didn't use.
    advisorySnapshotId: matching ? advisories.snapshotId : null,
    files: files.length,
    ...(delta === undefined ? {} : { delta: { mergeBase: delta.mergeBase } }),
    // Too-large files first: they make the scan incomplete, so a crowd of other left-out files
    // must not push their names past the listing cap.
    ...notAnalyzedOf([
      ...[...unread]
        .toSorted(compareStrings)
        .map((path): LeftOut => ({ path, reason: 'too-large' })),
      ...leftOut,
    ]),
    adapters: selected.map(({ adapter, detection }) => ({
      id: adapter.id,
      version: adapter.version,
      protocolVersion: adapter.protocolVersion,
      coverageTier: claimedTier(adapter.coverage()),
      files: detection.files.length,
      ecosystems: detection.ecosystems,
    })),
    analyzers: analyzers.toSorted((a, b) => compareStrings(a.id, b.id)),
    ...factsOf(
      routeCheck.routes,
      reached.graph,
      { known: matching, packages },
      delta,
      finalFindings,
      files,
    ),
    // Tiers from the gate policy in .kawal.yml (FR-PRIO-02); the default is the risk-based tier.
    findings: finalFindings,
  };
  // Our own output is checked too: a result that breaks its schema is a bug, not a report.
  const checked = validateScanResult(result);
  if (!checked.ok) {
    throw new KawalError(
      'SCAN_RESULT_INVALID',
      `Scan produced an invalid result: ${checked.error.map((i) => `${i.path || '/'} ${i.message}`).join('; ')}`,
    );
  }
  return checked.value;
}

/**
 * The context analyzers run with. Each file belongs to the first selected adapter that owns it.
 * A file is read once, however many findings it has.
 */
function analyzerContext(
  files: readonly string[],
  selected: readonly { adapter: LanguageAdapter; detection: { files: readonly string[] } }[],
  readText: ((path: string) => Promise<string>) | undefined,
): AnalyzerContext {
  const inScope = new Set(files);
  const owners = new Map<string, LanguageAdapter>();
  for (const { adapter, detection } of selected) {
    for (const file of detection.files) {
      if (!owners.has(file)) {
        owners.set(file, adapter);
      }
    }
  }
  const sources = new Map<string, Promise<string>>();
  return {
    files,
    normalize: async (file, range) => {
      if (!inScope.has(file)) {
        throw new KawalError('SCAN_FILE_DENIED', `"${file}" is not in scope.`);
      }
      if (readText === undefined) {
        throw new KawalError(
          'SCAN_INPUT_INVALID',
          'Code cannot be normalized: files cannot be read.',
        );
      }
      const source = sources.get(file) ?? readText(file);
      sources.set(file, source);
      const slice = { path: file, source: await source, range };
      const owner = owners.get(file);
      return owner === undefined
        ? whitespaceNormalizer.normalizeSlice(slice)
        : owner.normalizeSlice(slice);
    },
    ownerOf: (file) => {
      const owner = owners.get(file);
      return owner === undefined
        ? undefined
        : { adapterId: owner.id, coverageTier: claimedTier(owner.coverage()) };
    },
  };
}

/**
 * An analyzer's versions must fit the scan-result schema. Checked here, so a bad one fails only
 * that analyzer (NFR-08), not the whole scan when the result is validated.
 */
function checkOutput(id: string, output: AnalyzerOutput): void {
  const invalid = (what: string) =>
    new KawalError('SCAN_ANALYZER_OUTPUT_INVALID', `Analyzer "${id}" reported ${what}.`);
  if (output.version === '') {
    throw invalid('an empty version');
  }
  if (output.ruleset !== undefined && !/^[0-9a-f]{64}$/.test(output.ruleset)) {
    throw invalid('a rule-set version that is not a SHA-256');
  }
}

/** An adapter's dependency must point at a real line of a file it owns; anything else is dropped. */
function isPlausible(dependency: ResolvedDependency, owned: ReadonlySet<string>): boolean {
  const { file, startLine, endLine } = dependency.location;
  return (
    owned.has(file) &&
    Number.isInteger(startLine) &&
    startLine >= 1 &&
    Number.isInteger(endLine) &&
    endLine >= startLine &&
    dependency.name !== '' &&
    dependency.version !== ''
  );
}

/** In a delta scan, `new` (introduced by the change) unless the merge base has the same finding. */
function withStatus(
  findings: readonly Finding[],
  delta: ScanInput['delta'],
  preexisting: readonly string[],
): readonly Finding[] {
  if (delta === undefined) {
    return findings;
  }
  // `preexisting`: with the whole repository's routes, findings whose route was already open at the
  // merge base, which the base scan of the changed files alone could not have seen.
  const baseline = new Set([...delta.baseline, ...preexisting]);
  const unknown = new Set(delta.baselineUnknown ?? []);
  const moves = new Map((delta.moves ?? []).map((move) => [`${move.to} ${move.renameKey}`, move]));
  return findings.map((finding) => {
    if (baseline.has(finding.fingerprint) || unknown.has(analyzerOfKind(finding.kind) ?? '')) {
      return { ...finding, status: 'baseline', introducedBy: 'base' };
    }
    // I3: the same finding in a renamed file is not new.
    const [first, ...rest] = finding.evidence;
    const key = (first.data as { renameKey?: unknown }).renameKey;
    const moved =
      typeof key === 'string' ? moves.get(`${finding.location.file} ${key}`) : undefined;
    return moved === undefined
      ? { ...finding, status: 'new', introducedBy: 'pr' }
      : {
          ...finding,
          evidence: [
            {
              ...first,
              data: {
                ...first.data,
                renamedFrom: { file: moved.from, fingerprint: moved.fingerprint },
              },
            },
            ...rest,
          ],
          status: 'baseline',
          introducedBy: 'base',
        };
  });
}

/** Findings a maintainer ignored: kept, but `ignored` and `info`, whatever the gate said. */
function withIgnores(findings: readonly Finding[], ignored: ScanInput['ignored']): Finding[] {
  const set = new Set((ignored ?? []).filter((entry) => !entry.startsWith('!')));
  // `!<fingerprint>`: explicitly un-ignored, so an alias can't ignore it again.
  const notIgnored = new Set(
    (ignored ?? []).filter((entry) => entry.startsWith('!')).map((entry) => entry.slice(1)),
  );
  // An ignore recorded under an older fingerprint of the finding (version 1, or before a rename)
  // still applies: the control plane re-keys it to the new fingerprint afterwards (I2, I3). An
  // explicit un-ignore of the finding's own fingerprint wins over that.
  return findings.map((finding) =>
    set.has(finding.fingerprint) ||
    (!notIgnored.has(finding.fingerprint) &&
      fingerprintAliases(finding).some((alias) => set.has(alias)))
      ? { ...finding, status: 'ignored', tier: 'info' }
      : finding,
  );
}

/** One finding per fingerprint (the first after sorting), in fingerprint order. */
function uniqueByFingerprint(findings: readonly Finding[]): Finding[] {
  const sorted = findings.toSorted((a, b) => compareStrings(a.fingerprint, b.fingerprint));
  return sorted.filter(
    (finding, i) => i === 0 || sorted[i - 1]?.fingerprint !== finding.fingerprint,
  );
}

/** The routes of the files in scope, as each adapter with a `frameworks` provider reads them. */
type ExtractedRoutes =
  | { readonly kind: 'none' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'read'; readonly routes: Route[] };

async function extractRoutes(
  selected: readonly { adapter: LanguageAdapter; detection: { files: readonly string[] } }[],
  context: AnalyzerContext,
  readText: ((path: string) => Promise<string>) | undefined,
): Promise<ExtractedRoutes> {
  const providers = selected.filter(({ adapter }) => adapter.frameworks !== undefined);
  if (providers.length === 0) {
    return { kind: 'none' };
  }
  if (readText === undefined) {
    return { kind: 'unreadable' };
  }
  const routes: Route[] = [];
  try {
    const inScope = new Set(context.files);
    for (const { adapter, detection } of providers) {
      const owned = new Set(detection.files.filter((file) => inScope.has(file)));
      routes.push(
        ...((await adapter.frameworks?.routes({
          files: [...owned],
          readText: (path) =>
            owned.has(path)
              ? readText(path)
              : Promise.reject(
                  new KawalError(
                    'SCAN_FILE_DENIED',
                    `Adapter "${adapter.id}" may not read "${path}".`,
                  ),
                ),
        })) ?? []),
      );
    }
  } catch (error) {
    return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
  return { kind: 'read', routes };
}

/**
 * Access-control checks (FR-AUTH-04): the routes each adapter with a `frameworks` provider
 * extracts from the files it owns, then `@kawal/authz` flags a route that lacks the guard its
 * siblings share. Pushes the findings; returns the `authz` analyzer's entry, or none when no
 * adapter extracts routes. A provider that throws fails only this check (NFR-08).
 */
async function checkRoutes(
  extracted: ExtractedRoutes,
  context: AnalyzerContext,
  input: ScanInput,
  delta: ScanInput['delta'],
  findings: Finding[],
): Promise<{ analyzers: ScanAnalyzerInfo[]; routes: Route[]; preexisting: string[] }> {
  if (extracted.kind === 'none') {
    return { analyzers: [], routes: [], preexisting: [] };
  }
  const info = { id: 'authz' };
  if (extracted.kind === 'unreadable') {
    return {
      analyzers: [{ ...info, status: 'skipped', reason: 'files could not be read' }],
      routes: [],
      preexisting: [],
    };
  }
  const failed = (reason: string) => ({
    analyzers: [
      { ...info, status: 'failed' as const, reason: reason === '' ? 'unknown error' : reason },
    ],
    routes: [],
    preexisting: [],
  });
  if (extracted.kind === 'failed') {
    return failed(extracted.reason);
  }
  const { routes } = extracted;
  try {
    const inScope = new Set(context.files);
    // With the repository map, a changed route is compared with its siblings anywhere, and the
    // merge base's side is what the map holds for the files the change left alone, plus the base
    // routes of the changed files (identical content outside the change needs no second parse).
    const whole = input.repository?.routes;
    const baseRoutes =
      whole !== undefined && delta?.baseRoutes !== undefined
        ? [...whole.filter((route) => !inScope.has(route.file)), ...delta.baseRoutes]
        : delta?.baseRoutes;
    const checked = await routeFindingsWithOrigin({
      routes: whole ?? routes,
      ...(baseRoutes === undefined ? {} : { baseRoutes }),
      files: inScope,
      analyzer: `authz@${input.kawalVersion}`,
      normalize: context.normalize,
      ownerOf: context.ownerOf,
    });
    findings.push(...checked.findings);
    return {
      analyzers: [{ ...info, status: 'ran' }],
      routes: sortedRoutes(routes),
      preexisting: whole === undefined ? [] : checked.preexisting,
    };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

/** Routes in the order the result lists them: by file, line, then method. */
export function sortedRoutes(routes: readonly Route[]): Route[] {
  return routes.toSorted(
    (a, b) =>
      compareStrings(a.file, b.file) ||
      a.startLine - b.startLine ||
      compareStrings(a.method, b.method),
  );
}

/**
 * Reachability (FR-REACH-01): the call graph each adapter with a `callGraph` provider builds from
 * the files it owns, then `@kawal/reachability` scores the code findings a route handler can
 * reach. Returns the findings (re-scored where a route reaches them) and the `reachability`
 * analyzer's entry, or none when no adapter builds a graph. A provider that throws fails only
 * this step (NFR-08); the findings stay as they were.
 */
async function checkReachability(
  selected: readonly { adapter: LanguageAdapter; detection: { files: readonly string[] } }[],
  context: AnalyzerContext,
  readText: ((path: string) => Promise<string>) | undefined,
  input: ScanInput,
  getGraphs: () => Promise<CallGraph[]>,
  findings: readonly Finding[],
): Promise<{ findings: Finding[]; analyzers: ScanAnalyzerInfo[]; graph?: GraphSummary }> {
  const providers = selected.filter(({ adapter }) => adapter.callGraph !== undefined);
  if (providers.length === 0) {
    return { findings: [...findings], analyzers: [] };
  }
  const info = { id: 'reachability' };
  if (readText === undefined) {
    return {
      findings: [...findings],
      analyzers: [{ ...info, status: 'skipped', reason: 'files could not be read' }],
    };
  }
  try {
    const built = await getGraphs();
    // The facts describe the changed files; scoring may use the whole repository's graphs
    // (ADR-019 step 2). An empty map (nothing parsed) falls back to the changed files' graphs.
    const summary = summarizeCallGraph(built);
    const wide = input.repository?.graphs;
    const scoring = wide?.some((graph) => graph.functions.length > 0) === true ? [...wide] : built;
    return {
      findings: applyDependencyReach({
        findings: applyReachability({
          findings,
          graphs: scoring,
          analyzer: `reachability@${input.kawalVersion}`,
        }),
        graphs: scoring,
        symbols: input.vulnSymbols ?? [],
        ...(input.advisories === undefined
          ? {}
          : { advisories: (ecosystem, name) => input.advisories?.lookup(ecosystem, name) ?? [] }),
        analyzer: `reachability@${input.kawalVersion}`,
      }),
      analyzers: [{ ...info, status: 'ran' }],
      ...(summary === undefined ? {} : { graph: summary }),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      findings: [...findings],
      analyzers: [{ ...info, status: 'failed', reason: reason === '' ? 'unknown error' : reason }],
    };
  }
}

/** The call graph of each adapter with a `callGraph` provider, built from the files it owns. */
async function buildGraphs(
  selected: readonly { adapter: LanguageAdapter; detection: { files: readonly string[] } }[],
  context: AnalyzerContext,
  readText: ((path: string) => Promise<string>) | undefined,
  routes: readonly Route[],
): Promise<CallGraph[]> {
  if (readText === undefined) {
    return [];
  }
  const inScope = new Set(context.files);
  const built: CallGraph[] = [];
  for (const { adapter, detection } of selected) {
    if (adapter.callGraph === undefined) {
      continue;
    }
    const owned = new Set(detection.files.filter((file) => inScope.has(file)));
    built.push(
      await adapter.callGraph.build(
        {
          files: [...owned],
          readText: (path) =>
            owned.has(path)
              ? readText(path)
              : Promise.reject(
                  new KawalError(
                    'SCAN_FILE_DENIED',
                    `Adapter "${adapter.id}" may not read "${path}".`,
                  ),
                ),
        },
        routes,
      ),
    );
  }
  return built;
}

/** At most this many packages go into the result; the rest are cut and the result says so. */
const MAX_PACKAGES = 10_000;

function dependencyFact(dependency: ResolvedDependency): DependencyFact {
  return {
    ecosystem: dependency.ecosystem,
    name: dependency.name,
    version: dependency.version,
    direct: dependency.direct,
    ...(dependency.scope === undefined ? {} : { scope: dependency.scope }),
  };
}

function compareDependencies(a: DependencyFact, b: DependencyFact): number {
  return (
    compareStrings(a.ecosystem, b.ecosystem) ||
    compareStrings(a.name, b.name) ||
    compareStrings(a.version, b.version)
  );
}

/** Unique packages (one adapter's lockfile can list a package twice), sorted. */
function uniquePackages(packages: readonly DependencyFact[]): DependencyFact[] {
  const seen = new Set<string>();
  const unique: DependencyFact[] = [];
  for (const dependency of packages.toSorted(compareDependencies)) {
    const key = [dependency.ecosystem, dependency.name, dependency.version].join('\u0000');
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(dependency);
    }
  }
  return unique;
}

function factsOf(
  routes: readonly Route[],
  graph: GraphSummary | undefined,
  resolved: { readonly known: boolean; readonly packages: readonly DependencyFact[] },
  delta: ScanInput['delta'],
  findings: readonly Finding[],
  files: readonly string[],
): { facts?: NonNullable<ScanResult['facts']> } {
  const packages = resolved.known ? uniquePackages(resolved.packages) : [];
  // Only a change scan with the base routes can say what changed (FR-DIFF-01).
  const diff =
    delta?.baseRoutes === undefined
      ? undefined
      : diffFacts({
          base: {
            routes: delta.baseRoutes,
            ...(delta.baseFacts?.callGraph === undefined
              ? {}
              : { callGraph: delta.baseFacts.callGraph }),
            ...(delta.baseFacts?.dependencies === undefined
              ? {}
              : { dependencies: delta.baseFacts.dependencies }),
          },
          head: {
            routes,
            ...(graph === undefined ? {} : { callGraph: graph }),
            ...(resolved.known ? { dependencies: packages } : {}),
          },
          findings,
        });
  // Where to look first needs the call graph, and only means something for a change.
  const risk =
    delta === undefined || graph === undefined
      ? undefined
      : rankChange({
          callGraph: graph,
          ...(delta.changedLines === undefined ? {} : { changedLines: delta.changedLines }),
          findings,
          diff: diff?.entries ?? [],
        });
  const repoMap = buildRepoMap({
    files,
    changeScan: delta !== undefined,
    routes,
    ...(graph === undefined ? {} : { callGraph: graph }),
    findings,
    dependencies: packages,
  });
  if (
    routes.length === 0 &&
    graph === undefined &&
    packages.length === 0 &&
    diff === undefined &&
    risk === undefined &&
    repoMap.modules.length === 0
  ) {
    return {};
  }
  return {
    facts: {
      ...(routes.length === 0
        ? {}
        : { routes: routes.map((r) => ({ ...r, guards: [...r.guards] })) }),
      ...(graph === undefined
        ? {}
        : {
            callGraph: {
              truncated: graph.truncated,
              functions: graph.functions.map(({ params, ...fn }) => ({
                ...fn,
                ...(params === undefined ? {} : { params: [...params] }),
              })),
              calls: graph.calls.map((call) => ({ ...call })),
              entries: graph.entries.map((entry) => ({ ...entry, guards: [...entry.guards] })),
              externals: graph.externals.map((external) => ({ ...external })),
            },
          }),
      ...(packages.length === 0
        ? {}
        : {
            dependencies: {
              truncated: packages.length > MAX_PACKAGES,
              packages: packages.slice(0, MAX_PACKAGES).map((p) => ({ ...p })),
            },
          }),
      ...(repoMap.modules.length === 0 ? {} : { repoMap }),
      ...(risk === undefined || risk.functions.length === 0
        ? {}
        : {
            risk: {
              lineRangesKnown: risk.lineRangesKnown,
              truncated: risk.truncated,
              functions: risk.functions.map((f) => ({
                ...f,
                signals: f.signals.map((s) => ({ ...s })),
              })),
              areas: risk.areas.map((a) => ({ ...a, reasons: [...a.reasons] })),
            },
          }),
      ...(diff === undefined || diff.entries.length === 0
        ? {}
        : { diff: { truncated: diff.truncated, entries: diff.entries.map((e) => ({ ...e })) } }),
    },
  };
}
