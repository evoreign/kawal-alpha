import { stat, readFile } from 'node:fs/promises';
import path from 'node:path';

import { createGenericAdapter, genericDependencies } from '@kawal/adapter-generic';
import { createJsTsAdapter, npmDependencies } from '@kawal/adapter-js-ts';
import type { EntryPoint, FunctionFact, LanguageAdapter, Route } from '@kawal/adapter-sdk';
import {
  compareStrings,
  filterPaths,
  isRepoPath,
  KawalError,
  validateConfig,
  validateScanResult,
} from '@kawal/core';
import type { DependencyFact, KawalConfig, ScanFacts, ScanResult } from '@kawal/core';
import type { AdvisoryIndex } from '@kawal/advisories';
import { buildStructure, runScan } from '@kawal/pipeline';
import type { RepositoryMap, ScanAnalyzer, StructureStore } from '@kawal/pipeline';
import { parseVulnSymbols } from '@kawal/reachability';
import type { VulnSymbolEntry } from '@kawal/reachability';
import { MAX_FILE_BYTES as MAX_PROSE_BYTES, scanInjection } from '@kawal/injection';
import { scanSecrets } from '@kawal/secrets';
import type { GitleaksTool } from '@kawal/secrets';
import { scanTaint } from '@kawal/taint';
import type { OpengrepTool } from '@kawal/taint';

import packageJson from '../package.json' with { type: 'json' };
import { openSnapshot } from './advisories.ts';
import { buildReviewContext } from './review-context.ts';
import type { ReviewContextJob } from './review-context.ts';
import { NO_TIMINGS } from './timings.ts';
import type { StepTimings } from './timings.ts';

/**
 * What the fetch stage hands to the analyze stage (ARCHITECTURE §14.1): the snapshot's file list,
 * the validated config, and whether an advisory snapshot comes with it. In sandbox mode it travels
 * as `/inputs/job.json`, and the advisory snapshot is mounted at `/data`.
 */
export interface AnalyzeJob {
  readonly files: readonly string[];
  /**
   * With `delta`: changed files inside a folder of installed dependencies. No check reads them;
   * they are only recorded in the result (see `ScanInput.vendoredFiles`).
   */
  readonly vendoredFiles?: readonly string[];
  readonly config: KawalConfig;
  readonly configSource: string | null;
  readonly advisories: boolean;
  /** Set when `files` are only a change's files: the merge base and the fingerprints found there. */
  readonly delta?: {
    readonly mergeBase: string;
    readonly baseline: readonly string[];
    /** Analyzers that failed in the base run: their findings are `baseline`, not `new` (B11). */
    readonly baselineUnknown?: readonly string[];
    /** I3: base findings of files the change renamed (see `ScanInput.delta.moves`). */
    readonly moves?: readonly {
      readonly from: string;
      readonly to: string;
      readonly renameKey: string;
      readonly fingerprint: string;
    }[];
    /** The routes of the changed files at the merge base (FR-AUTH-05). */
    readonly baseRoutes?: readonly Route[];
    /** The lines of each file the change touched; a file not listed counts as changed throughout. */
    readonly changedLines?: Readonly<Record<string, readonly (readonly [number, number])[]>>;
    /** The call graph and packages of those files at the merge base, for the facts diff (FR-DIFF-01). */
    readonly baseFacts?: {
      readonly callGraph?: {
        readonly truncated: boolean;
        readonly functions: readonly FunctionFact[];
        readonly calls: readonly { readonly from: string; readonly to: string }[];
        readonly entries: readonly EntryPoint[];
      };
      readonly dependencies?: readonly DependencyFact[];
    };
  };
  /** Fingerprints of findings marked as false positives (`--ignored`). */
  readonly ignored?: readonly string[];
  /**
   * With `delta`: unchanged manifests and lockfiles of the projects the change touches, readable
   * only by dependency resolution (FR-SCA-04), so a change to a lockfile alone is still checked.
   */
  readonly dependencyContext?: readonly string[];
  /**
   * ADR-019 step 2: read the whole repository's structure (routes and call graphs of every file in
   * `repositoryFiles`) in this stage, using `AnalyzeLocation.structureStore` when there is one, and
   * score the change with it. `files` stay the changed files: findings are reported only there.
   * Set for the head run of a change scan, never for the merge-base run.
   */
  readonly wholeRepository?: true;
  /** With `wholeRepository`: every file of the snapshot (`files` is only the change's). */
  readonly repositoryFiles?: readonly string[];
  /**
   * With `wholeRepository`: the git blob ID of each repository file that git says is unmodified,
   * so a cached file is found without being read. Files not listed are read and hashed.
   */
  readonly contentIds?: Readonly<Record<string, string>>;
  /**
   * With `delta`: also choose the unchanged documentation and functions the AI review may read
   * (FR-AI-15), scan exactly those files for secrets, and return them in `facts.reviewContext`.
   */
  readonly reviewContext?: ReviewContextJob;
}

/**
 * The unchanged files of `all` that resolving the dependencies of the projects `changed` touches
 * also needs (FR-SCA-04), such as the `package.json` beside a changed lockfile. Sorted.
 */
export function dependencyCompanions(changed: readonly string[], all: readonly string[]): string[] {
  const out = new Set<string>();
  for (const provider of [npmDependencies, genericDependencies]) {
    for (const file of provider.companions?.(changed, all) ?? []) {
      out.add(file);
    }
  }
  return [...out].toSorted(compareStrings);
}

/**
 * What the analyze stage can use: the checkout, the advisory snapshot if there is one, and the
 * tools that exist only inside the sandbox image (gitleaks, Opengrep) with a private in-memory
 * folder to work in.
 */
export interface AnalyzeLocation {
  readonly root: string;
  readonly snapshotDir?: string;
  /**
   * Without the analyze image's tools, why secrets and code rules are skipped, when it is not the
   * default "this scan used --no-sandbox": a scan that needs none of them (`--skip-tools`).
   */
  readonly skipToolsReason?: string;
  /**
   * Where per-file structure is kept between scans (one pack per repository, see
   * `StructurePack`); the runner loads it before the stage and saves it after. Absent: every
   * file is parsed.
   */
  readonly structureStore?: StructureStore;
  /**
   * The change's delta while the merge base's run is still going (NFR-04): the analyzers start at
   * once and the delta is awaited where it is read (`ScanInput.deltaLater`). Only for a job
   * without `delta`; never crosses into a Docker stage.
   */
  readonly pendingDelta?: Promise<NonNullable<AnalyzeJob['delta']>>;
  /**
   * One advisory snapshot for every run of this scan (NFR-04): the merge base's run and the
   * change's share it instead of opening it twice. The first run that needs it opens it and keeps
   * the promise here. Absent: each run opens its own.
   */
  readonly sharedAdvisories?: { index?: Promise<AdvisoryIndex> };
  /** Where each step's duration goes (`--timings`); absent: nothing is timed. Never in the result. */
  readonly timings?: StepTimings;
  readonly image?: {
    readonly gitleaks: GitleaksTool;
    readonly opengrep: OpengrepTool;
    readonly tempDir: string;
  };
}

/** Manifests and lockfiles are small; anything far larger isn't read. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/**
 * Reads UTF-8 text of the listed files under `root` and nothing else (a file that is not listed,
 * not a repository path, or very large is refused).
 */
export function fileReader(
  root: string,
  listed: ReadonlySet<string>,
): (file: string) => Promise<string> {
  return async (file) => {
    if (!listed.has(file) || !isRepoPath(file)) {
      throw new KawalError('STAGE_FILE_DENIED', `"${file}" is not part of the scan.`);
    }
    const full = path.join(root, file);
    if ((await stat(full)).size > MAX_FILE_BYTES) {
      throw new KawalError(
        'STAGE_FILE_DENIED',
        `"${file}" is larger than ${String(MAX_FILE_BYTES)} bytes.`,
      );
    }
    return readFile(full, 'utf8');
  };
}

/**
 * The analyze stage: the same code in-process and inside the sandbox. The results differ only in
 * what needs the image: secrets and code rules are checked in the sandbox and recorded as skipped
 * in-process. Adapters read only files of the job, through `readText`.
 */
export async function analyze(job: AnalyzeJob, at: AnalyzeLocation): Promise<ScanResult> {
  const timings = at.timings ?? NO_TIMINGS;
  const adapters = await createAdapters();
  const readText = fileReader(at.root, new Set([...job.files, ...(job.dependencyContext ?? [])]));
  const { snapshotDir } = at;
  const open = (dir: string) =>
    timings.time('advisories', () =>
      openSnapshot(
        dir,
        (ecosystem, name) =>
          // Each adapter normalizes names of its own ecosystems and leaves others unchanged.
          adapters.reduce(
            (current, adapter) =>
              adapter.dependencies?.normalizeName?.(ecosystem, current) ?? current,
            name,
          ),
        // The data files are read on the first lookup only: most changes look nothing up.
        { lazy: true },
      ),
    );
  const shared = at.sharedAdvisories;
  const advisories =
    job.advisories && snapshotDir !== undefined
      ? await (shared === undefined ? open(snapshotDir) : (shared.index ??= open(snapshotDir)))
      : undefined;
  let repository: RepositoryMap | undefined;
  let structure: NonNullable<ScanResult['facts']>['structure'];
  if (job.wholeRepository === true) {
    // The stage reads every file of the checkout, so it runs where the checkout is trusted to be
    // read: in the sandbox, or in this process for --no-sandbox. A failed pass leaves the scan as
    // a plain change scan (NFR-08).
    try {
      const started = performance.now();
      const built = await timings.time('structure', () =>
        buildStructure({
          files: job.repositoryFiles ?? job.files,
          config: job.config,
          adapters,
          readText: fileReader(at.root, new Set(job.repositoryFiles ?? job.files)),
          contentIds: new Map(Object.entries(job.contentIds ?? {})),
          ...(at.structureStore === undefined ? {} : { store: at.structureStore }),
        }),
      );
      repository = built.map;
      structure = { ...built.facts, millis: Math.round(performance.now() - started) };
    } catch (error) {
      process.stderr.write(
        `kawal: the whole-repository structure pass failed (${error instanceof Error ? error.message : String(error)}); scanning the change alone.\n`,
      );
    }
  }
  // `scan` is what runScan spends outside the analyzers and the call graph: dependency matching,
  // routes, reachability and the gate.
  const result = await timings.time('scan', async () =>
    runScan({
      files: job.files,
      config: job.config,
      configSource: job.configSource,
      adapters,
      kawalVersion: packageJson.version,
      readText,
      ...(advisories === undefined ? {} : { advisories }),
      analyzers: imageAnalyzers(at, job.config.injection?.exclude).map((analyzer) =>
        timed(analyzer, timings),
      ),
      vulnSymbols: await loadVulnSymbols(at.image?.opengrep.rules ?? DEFAULT_RULES),
      ...(job.delta === undefined ? {} : { delta: job.delta }),
      ...(job.delta === undefined && at.pendingDelta !== undefined
        ? { deltaLater: at.pendingDelta }
        : {}),
      ...(job.ignored === undefined ? {} : { ignored: job.ignored }),
      ...(job.dependencyContext === undefined ? {} : { dependencyContext: job.dependencyContext }),
      ...(job.vendoredFiles === undefined ? {} : { vendoredFiles: job.vendoredFiles }),
      ...(repository === undefined ? {} : { repository }),
    }),
  );
  let reviewContext: ScanFacts['reviewContext'];
  const contextJob = job.reviewContext;
  // runScan has awaited a pending delta already.
  const delta = job.delta ?? (at.pendingDelta === undefined ? undefined : await at.pendingDelta);
  const changedLines = delta?.changedLines;
  if (contextJob !== undefined && delta !== undefined) {
    // Extra, like the structure facts: a pass that fails leaves the scan without a context.
    try {
      reviewContext = await timings.time('reviewContext', () =>
        buildReviewContext({
          root: at.root,
          // The repository's `paths` filters apply to context too: an excluded file is never sent.
          job: {
            ...contextJob,
            docFiles: filterPaths(
              contextJob.docFiles,
              job.config.paths?.include,
              job.config.paths?.exclude,
            ),
          },
          changed: job.files,
          changedLines: changedLines ?? {},
          graphs: repository?.graphs ?? [],
          repositoryFiles: new Set(
            filterPaths(
              job.repositoryFiles ?? [],
              job.config.paths?.include,
              job.config.paths?.exclude,
            ),
          ),
          image:
            at.image === undefined
              ? undefined
              : { gitleaks: at.image.gitleaks, tempDir: at.image.tempDir },
        }),
      );
    } catch (error) {
      process.stderr.write(
        `kawal: the review context failed (${error instanceof Error ? error.message : String(error)}); the review has no context.
`,
      );
    }
  }
  if (structure === undefined && reviewContext === undefined) {
    return result;
  }
  // These facts are extra: a result they would make invalid is returned without them.
  const checked = validateScanResult({
    ...result,
    facts: {
      ...result.facts,
      ...(structure === undefined ? {} : { structure }),
      ...(reviewContext === undefined ? {} : { reviewContext }),
    },
  });
  return checked.ok ? checked.value : result;
}

/** Adapter creation in progress: the parsers' WebAssembly set-up must not run twice at once. */
let creating: Promise<unknown> = Promise.resolve();

/**
 * Fresh adapters for one run. Runs that overlap (the merge base's and the change's) create them
 * one after the other: loading two parsers at the same time fails ("Incompatible language
 * version").
 */
function createAdapters(): Promise<LanguageAdapter[]> {
  const next = creating.then(async () => [await createJsTsAdapter(), await createGenericAdapter()]);
  creating = next.catch(() => undefined);
  return next;
}

/**
 * An analyzer whose run is timed under its id, and the call graph it asks for under `callGraph`
 * (built once, by the first analyzer that asks).
 */
function timed(analyzer: ScanAnalyzer, timings: StepTimings): ScanAnalyzer {
  if (!('run' in analyzer)) {
    return analyzer;
  }
  return {
    ...analyzer,
    run: (context) =>
      timings.time(analyzer.id, () => {
        const { callGraph } = context;
        return analyzer.run(
          callGraph === undefined
            ? context
            : { ...context, callGraph: () => timings.time('callGraph', callGraph) },
        );
      }),
  };
}

/** Kawal's rules in a checkout of this repository; the image keeps them elsewhere. */
const DEFAULT_RULES = path.resolve(import.meta.dirname, '../../../rules');

/** The files of vulnerable functions, one per language folder of the rules. */
const VULN_SYMBOL_FILES = ['js-ts/vuln-symbols.yaml', 'python/vuln-symbols.yaml'];

/**
 * Which functions of which packages advisories are about, from Kawal's rules. A missing file means
 * no data (nothing is claimed about reachability); a malformed one fails the scan, since a typo
 * must not turn entries off unnoticed.
 */
async function loadVulnSymbols(rules: string): Promise<VulnSymbolEntry[]> {
  const entries: VulnSymbolEntry[] = [];
  for (const file of VULN_SYMBOL_FILES) {
    let text: string;
    try {
      text = await readFile(path.join(rules, file), 'utf8');
    } catch {
      continue;
    }
    entries.push(...parseVulnSymbols(text, file));
  }
  return entries;
}

/**
 * The check for text that tries to steer an AI reader (FR-INJ-01). It needs no tool from the image,
 * so it runs in every mode. Files that are too large to be prose are not read.
 */
function injectionAnalyzer(at: AnalyzeLocation, exclude?: readonly string[]): ScanAnalyzer {
  return {
    id: 'injection',
    run: async ({ files, normalize }) => ({
      findings: await scanInjection({
        // `injection.exclude` (base-branch config) narrows this check only; other analyzers keep the files.
        files: filterPaths(files, undefined, exclude),
        normalize,
        analyzer: 'injection',
        readText: async (file) => {
          const full = path.join(at.root, ...file.split('/'));
          const info = await stat(full);
          return info.isFile() && info.size <= MAX_PROSE_BYTES ? readFile(full, 'utf8') : undefined;
        },
      }),
    }),
  };
}

/** The analyzers whose tools exist only in the sandbox image: run there, skipped elsewhere. */
function imageAnalyzers(at: AnalyzeLocation, injectionExclude?: readonly string[]): ScanAnalyzer[] {
  const { image } = at;
  if (image === undefined) {
    const reason = (tool: string) =>
      at.skipToolsReason ??
      `${tool} runs only in the sandbox image, and this scan used --no-sandbox`;
    return [
      { id: 'secrets', tool: 'gitleaks', unavailable: reason('gitleaks') },
      { id: 'taint', tool: 'opengrep', unavailable: reason('Opengrep') },
      injectionAnalyzer(at, injectionExclude),
    ];
  }
  const { tempDir } = image;
  return [
    {
      id: 'secrets',
      tool: 'gitleaks',
      everyFile: true,
      run: ({ files }) =>
        scanSecrets({ tool: image.gitleaks, tempDir, snapshotRoot: at.root, files }),
    },
    {
      id: 'taint',
      tool: 'opengrep',
      run: ({ files, normalize, ownerOf, callGraph }) =>
        scanTaint({
          tool: image.opengrep,
          tempDir,
          snapshotRoot: at.root,
          files,
          normalize,
          ownerOf,
          ...(callGraph === undefined ? {} : { callGraph }),
        }),
    },
    injectionAnalyzer(at, injectionExclude),
  ];
}

/** Checks a job read from a file before the stage uses it. Throws `STAGE_INPUT_INVALID`. */
export function parseAnalyzeJob(data: unknown): AnalyzeJob {
  const invalid = (reason: string) =>
    new KawalError('STAGE_INPUT_INVALID', `Analyze job is invalid: ${reason}.`);
  if (typeof data !== 'object' || data === null) {
    throw invalid('not an object');
  }
  const {
    files,
    vendoredFiles,
    config,
    configSource,
    advisories,
    delta,
    ignored,
    dependencyContext,
    wholeRepository,
    repositoryFiles,
    contentIds,
    reviewContext,
  } = data as Record<string, unknown>;
  if (!Array.isArray(files) || !files.every((f) => typeof f === 'string' && isRepoPath(f))) {
    throw invalid('files must be repository-relative paths');
  }
  if (
    vendoredFiles !== undefined &&
    !(
      Array.isArray(vendoredFiles) &&
      vendoredFiles.every((f) => typeof f === 'string' && isRepoPath(f))
    )
  ) {
    throw invalid('vendoredFiles must be repository-relative paths');
  }
  if (configSource !== null && typeof configSource !== 'string') {
    throw invalid('configSource must be a string or null');
  }
  if (typeof advisories !== 'boolean') {
    throw invalid('advisories must be true or false');
  }
  if (delta !== undefined && !isDelta(delta)) {
    throw invalid('delta must hold a commit ID, a list of fingerprints, and optionally routes');
  }
  if (
    dependencyContext !== undefined &&
    !(
      Array.isArray(dependencyContext) &&
      dependencyContext.every((f) => typeof f === 'string' && isRepoPath(f))
    )
  ) {
    throw invalid('dependencyContext must be repository-relative paths');
  }
  if (wholeRepository !== undefined && wholeRepository !== true) {
    throw invalid('wholeRepository must be true when present');
  }
  if (
    repositoryFiles !== undefined &&
    !(
      Array.isArray(repositoryFiles) &&
      repositoryFiles.every((f) => typeof f === 'string' && isRepoPath(f))
    )
  ) {
    throw invalid('repositoryFiles must be repository-relative paths');
  }
  if (
    contentIds !== undefined &&
    !(
      isObject(contentIds) &&
      Object.entries(contentIds).every(
        ([file, id]) => isRepoPath(file) && typeof id === 'string' && /^[0-9a-f]{40,64}$/.test(id),
      )
    )
  ) {
    throw invalid('contentIds must map repository paths to git object IDs');
  }
  if (
    reviewContext !== undefined &&
    !(
      isObject(reviewContext) &&
      isStringList(reviewContext.identifiers, (s) => s.length <= 256) &&
      isStringList(reviewContext.docFiles, isRepoPath)
    )
  ) {
    throw invalid('reviewContext must list identifiers and documentation files');
  }
  if (ignored !== undefined && !isFingerprintList(ignored)) {
    throw invalid('ignored must be a list of fingerprints');
  }
  const checked = validateConfig(config);
  if (!checked.ok) {
    throw invalid(
      `config: ${checked.error.map((i) => `${i.path || '/'} ${i.message}`).join('; ')}`,
    );
  }
  return {
    files: files as string[],
    ...(vendoredFiles === undefined ? {} : { vendoredFiles: vendoredFiles as string[] }),
    config: checked.value,
    configSource,
    advisories,
    ...(delta === undefined ? {} : { delta }),
    ...(ignored === undefined ? {} : { ignored }),
    ...(dependencyContext === undefined
      ? {}
      : { dependencyContext: dependencyContext as string[] }),
    ...(wholeRepository === true ? { wholeRepository: true as const } : {}),
    ...(repositoryFiles === undefined ? {} : { repositoryFiles: repositoryFiles as string[] }),
    ...(contentIds === undefined ? {} : { contentIds: contentIds as Record<string, string> }),
    ...(reviewContext === undefined
      ? {}
      : { reviewContext: reviewContext as unknown as ReviewContextJob }),
  };
}

/**
 * A list of SHA-256 fingerprints (lowercase hex). An entry may start with `!`: that fingerprint was
 * explicitly un-ignored, so an older ignore matching it through an alias doesn't apply (I2, I3).
 */
export function isFingerprintList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (fingerprint) => typeof fingerprint === 'string' && /^!?[0-9a-f]{64}$/.test(fingerprint),
    )
  );
}

function isDelta(value: unknown): value is NonNullable<AnalyzeJob['delta']> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const {
    mergeBase,
    baseline,
    baselineUnknown,
    moves,
    baseRoutes,
    baseFacts,
    changedLines,
    ...rest
  } = value as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    (baselineUnknown === undefined || isStrings(baselineUnknown)) &&
    (moves === undefined || (Array.isArray(moves) && moves.every(isMove))) &&
    (baseFacts === undefined || isBaseFacts(baseFacts)) &&
    (changedLines === undefined || isChangedLines(changedLines)) &&
    (baseRoutes === undefined || (Array.isArray(baseRoutes) && baseRoutes.every(isRoute))) &&
    typeof mergeBase === 'string' &&
    /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(mergeBase) &&
    Array.isArray(baseline) &&
    baseline.every(
      (fingerprint) => typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint),
    )
  );
}

const ROUTE_KEYS = [
  'endLine',
  'file',
  'framework',
  'group',
  'guards',
  'method',
  'path',
  'public',
  'startLine',
];

function isMove(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { from, to, renameKey, fingerprint, ...rest } = value as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    typeof from === 'string' &&
    isRepoPath(from) &&
    typeof to === 'string' &&
    isRepoPath(to) &&
    typeof renameKey === 'string' &&
    /^[0-9a-f]{64}$/.test(renameKey) &&
    typeof fingerprint === 'string' &&
    /^[0-9a-f]{64}$/.test(fingerprint)
  );
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringList(value: unknown, ok: (s: string) => boolean): boolean {
  return (
    Array.isArray(value) &&
    value.length <= 5000 &&
    value.every((s) => typeof s === 'string' && ok(s))
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** File to `[first, last]` line pairs, with positive whole numbers and first not after last. */
function isChangedLines(value: unknown): boolean {
  return (
    isObject(value) &&
    Object.entries(value).every(
      ([file, spans]) =>
        isRepoPath(file) &&
        Array.isArray(spans) &&
        spans.every(
          (span) =>
            Array.isArray(span) &&
            span.length === 2 &&
            Number.isInteger(span[0]) &&
            Number.isInteger(span[1]) &&
            span[0] >= 1 &&
            span[0] <= span[1],
        ),
    )
  );
}

function isFunctionFact(value: unknown): boolean {
  return (
    isObject(value) &&
    ['id', 'file', 'name'].every((key) => typeof value[key] === 'string') &&
    Number.isInteger(value.startLine) &&
    Number.isInteger(value.endLine) &&
    (value.params === undefined || isStrings(value.params))
  );
}

function isEntryPoint(value: unknown): boolean {
  return (
    isObject(value) &&
    ['function', 'method', 'path'].every((key) => typeof value[key] === 'string') &&
    typeof value.public === 'boolean' &&
    isStrings(value.guards)
  );
}

function isDependencyFact(value: unknown): boolean {
  return (
    isObject(value) &&
    ['ecosystem', 'name', 'version'].every((key) => typeof value[key] === 'string') &&
    typeof value.direct === 'boolean' &&
    (value.scope === undefined || value.scope === 'prod' || value.scope === 'dev')
  );
}

/** The base side of the facts diff, as the base scan reported it (it crosses into the sandbox). */
function isBaseFacts(value: unknown): value is NonNullable<AnalyzeJob['delta']>['baseFacts'] {
  if (
    !isObject(value) ||
    Object.keys(value).some((k) => k !== 'callGraph' && k !== 'dependencies')
  ) {
    return false;
  }
  const { callGraph, dependencies } = value;
  const graphOk =
    callGraph === undefined ||
    (isObject(callGraph) &&
      typeof callGraph.truncated === 'boolean' &&
      Array.isArray(callGraph.functions) &&
      callGraph.functions.every(isFunctionFact) &&
      Array.isArray(callGraph.calls) &&
      callGraph.calls.every(
        (call) => isObject(call) && typeof call.from === 'string' && typeof call.to === 'string',
      ) &&
      Array.isArray(callGraph.entries) &&
      callGraph.entries.every(isEntryPoint));
  return (
    graphOk &&
    (dependencies === undefined ||
      (Array.isArray(dependencies) && dependencies.every(isDependencyFact)))
  );
}

/** A route fact, as the base scan reported it: every field present, of the right type. */
function isRoute(value: unknown): value is Route {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const route = value as Record<string, unknown>;
  const { handler, ...required } = route;
  return (
    (handler === undefined || typeof handler === 'string') &&
    Object.keys(required).toSorted().join() === ROUTE_KEYS.join() &&
    ['file', 'framework', 'group', 'method', 'path'].every(
      (key) => typeof route[key] === 'string',
    ) &&
    typeof route.public === 'boolean' &&
    Number.isInteger(route.startLine) &&
    Number.isInteger(route.endLine) &&
    Array.isArray(route.guards) &&
    route.guards.every((guard) => typeof guard === 'string')
  );
}
