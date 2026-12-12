import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Route } from '@kawal/adapter-sdk';

import {
  blocksScan,
  DEFAULT_CONFIG,
  filterPaths,
  isKawalError,
  KawalError,
  parseConfig,
  toCanonicalJson,
  validateScanResult,
} from '@kawal/core';
import type { JsonValue, KawalConfig, ScanResult } from '@kawal/core';
import type { AdvisoryIndex } from '@kawal/advisories';
import { renderAudit, renderReview, statusLine } from '@kawal/report';
import { changedIdentifiers, isDocPath } from '@kawal/review-input';
import { SANDBOX_PATHS } from '@kawal/sandbox';

import packageJson from '../package.json' with { type: 'json' };
import {
  currentSnapshotDir,
  httpDownload,
  OSV_ECOSYSTEMS,
  updateAdvisories,
} from './advisories.ts';
import type { Download } from './advisories.ts';
import { defaultAdvisoriesDir, dockerCliEnv } from './config.ts';
import { cleanBlobIds, gitDelta, gitPatch, readFilesAt, writeFilesAt } from './delta.ts';
import type { Delta } from './delta.ts';
import { buildChangeReviewInput, secretsScanned, writeReviewInput } from './review-input-file.ts';
import { analyze, dependencyCompanions, isFingerprintList, parseAnalyzeJob } from './job.ts';
import type { AnalyzeJob } from './job.ts';
import { isVendoredPath, listRepoFiles, listVendoredFiles } from './repo-files.ts';
import { NO_TIMINGS, stepTimings } from './timings.ts';
import type { StepTimings } from './timings.ts';
import { loadPack, PACK_FILE, withPack } from './structure.ts';
import {
  analyzeInSandbox,
  DEFAULT_ANALYZE_IMAGE,
  IMAGE_GITLEAKS,
  IMAGE_OPENGREP,
  runAnalyzeStage,
} from './sandboxed.ts';
import type { SandboxOptions } from './sandboxed.ts';

/** Where the CLI writes. Tests pass in-memory streams. */
export interface CliIo {
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
  /** Directory relative paths are resolved against. */
  readonly cwd: string;
  /** Replaces network downloads (tests). */
  readonly download?: Download;
}

/** Process exit codes. */
export const EXIT = { ok: 0, internalError: 1, usage: 2, config: 3, gateFailed: 4 } as const;

const CONFIG_FILES = ['.kawal.yml', '.kawal.yaml'];

const USAGE = `Usage: kawal scan [directory]
       kawal report <scan-result.json> [--verbose] [--out <file>]
       kawal advisories update

kawal scan scans a local checkout and prints the scan result as JSON. With --base, it scans only
what changed since that branch or commit, and marks each finding new or baseline. The analysis runs in the
hardened-Docker sandbox (no network, no secrets, read-only checkout), which needs Docker and the
analyze image (\`pnpm images:build\`). Dependency findings need an advisory snapshot.
kawal report turns a scan result (from kawal scan) into the Markdown review report to paste into
your own AI assistant. --label names what was reviewed; --max-chars sets the size limit.
kawal advisories update downloads OSV advisory data (npm, PyPI, Go) into a local snapshot that
scans use offline.

Options:
  --ignored <file>       A JSON list of finding fingerprints marked as false positives: they
                         are reported as ignored and never block.
  --base <rev>           Scan only the files changed since the merge base with <rev> (a branch,
                         tag, or commit), as a pull request would. Needs a git checkout.
  --scope <scope>        With --base: 'change' (default) or 'repository'. With 'repository', the
                         adapters also read every file in scope for routes and the call graph, and
                         the change is scored with them: reachability and the missing-guard check
                         see code outside the changed files. Findings are still reported only on
                         the change. facts.structure records how much was parsed. The read runs
                         in the analyze stage (in the sandbox when the scan uses it).
  --structure-cache <file>
                         With --scope repository: keep what each unchanged file yields in this
                         one pack file, so the next scan parses only what changed.
  --no-sandbox           Run the analysis in this process instead of the sandbox. Analyzers that
                         exist only in the image are skipped.
  --sandbox-image <ref>  Analyze-stage image tag or ID (default: ${DEFAULT_ANALYZE_IMAGE})
  --list-scope           Print the files a scan would check (the changed files in scope with
                         --base, else every file in scope) as JSON, and stop.
  --skip-tools <reason>  With --no-sandbox: skip secrets and code rules because this scan needs
                         none of them, recording <reason> instead of the default note.
  --disposable-vm        This machine is itself a throwaway sandbox (a Railway Sandbox VM made
                         for this one scan): run every analyzer here, with the tools where the
                         analyze image keeps them. Never use it on a machine that holds secrets.
  --advisories-dir <dir> Where advisory snapshots are kept (default: your cache folder, or
                         KAWAL_ADVISORIES_DIR)
  --verbose              With report: the full audit report instead of the review report
  --review-input <file>  With --base: also write the model's input for this change (the diff and
                         the changed files, in chunks) to <file>, for the AI review lane.
  --review-context       With --review-input and --base: also put unchanged documentation and
                         the callers and callees of changed functions in the review input, after
                         their own secrets scan (the callers need --scope repository).
  --timings              Also print how long each step took, in milliseconds, as one
                         'kawal: timings {...}' line on stderr. The result is unchanged.
  --out <file>           With report: write to <file> instead of stdout
  --label <text>         With report: what was reviewed (default: the working tree)
  --max-chars <n>        With report: size limit in characters (default: 60000)
  -h, --help             Show this help
  -v, --version          Show the Kawal version
`;

/** Runs the CLI with `args` (without the node and script paths) and returns the exit code. */
export async function runCli(args: readonly string[], io: CliIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      allowNegative: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        sandbox: { type: 'boolean', default: true },
        'sandbox-image': { type: 'string' },
        'disposable-vm': { type: 'boolean' },
        'list-scope': { type: 'boolean' },
        'review-input': { type: 'string' },
        'review-context': { type: 'boolean' },
        scope: { type: 'string' },
        'structure-cache': { type: 'string' },
        timings: { type: 'boolean' },
        'skip-tools': { type: 'string' },
        'advisories-dir': { type: 'string' },
        base: { type: 'string' },
        ignored: { type: 'string' },
        label: { type: 'string' },
        verbose: { type: 'boolean' },
        out: { type: 'string' },
        'max-chars': { type: 'string' },
      },
    });
  } catch (error) {
    io.stderr.write(`kawal: ${describe(error)}\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (parsed.values.version === true) {
    io.stdout.write(`${packageJson.version}\n`);
    return EXIT.ok;
  }
  const [command, directory = '.', ...extra] = parsed.positionals;
  // Internal: the analyze stage's entry inside the sandbox image (not in the usage text).
  if (command === '__stage' && directory === 'analyze' && extra.length === 0) {
    await runAnalyzeStage(async (data) => {
      const job = parseAnalyzeJob(data);
      // The map's pack comes in read-only through /inputs and the updated one goes out through
      // /scratch; the host checks it before keeping it.
      const pack =
        job.wholeRepository === true
          ? await loadPack(path.join(SANDBOX_PATHS.inputs, PACK_FILE))
          : undefined;
      const result = await analyze(job, {
        root: SANDBOX_PATHS.snapshot,
        snapshotDir: SANDBOX_PATHS.data,
        ...(pack === undefined ? {} : { structureStore: pack }),
        image: {
          gitleaks: IMAGE_GITLEAKS,
          opengrep: IMAGE_OPENGREP,
          tempDir: SANDBOX_PATHS.tmp,
        },
      });
      const bytes = await pack?.toBytes();
      if (bytes !== undefined) {
        await writeFile(path.join(SANDBOX_PATHS.scratch, PACK_FILE), bytes);
      }
      return result;
    });
    return EXIT.ok;
  }
  if (parsed.values.help === true || command === undefined) {
    io.stdout.write(USAGE);
    return command === undefined && parsed.values.help !== true ? EXIT.usage : EXIT.ok;
  }
  if (command === 'report' && extra.length === 0 && directory !== '.') {
    return runReport(path.resolve(io.cwd, directory), parsed.values, io);
  }
  if (command === 'advisories' && directory === 'update' && extra.length === 0) {
    try {
      await updateAdvisories(
        path.resolve(io.cwd, parsed.values['advisories-dir'] ?? defaultAdvisoriesDir()),
        Object.keys(OSV_ECOSYSTEMS).toSorted(),
        io.download ?? httpDownload,
        (line) => io.stderr.write(`${line}\n`),
      );
      return EXIT.ok;
    } catch (error) {
      io.stderr.write(`kawal: ${isKawalError(error) ? `${error.code}: ` : ''}${describe(error)}\n`);
      return EXIT.internalError;
    }
  }
  if (command !== 'scan' || extra.length > 0) {
    io.stderr.write(
      `kawal: unknown command or extra arguments: ${parsed.positionals.join(' ')}\n\n${USAGE}`,
    );
    return EXIT.usage;
  }

  const disposableVm = parsed.values['disposable-vm'] === true;
  const skipTools = parsed.values['skip-tools'];
  if (
    skipTools !== undefined &&
    (parsed.values.sandbox ||
      disposableVm ||
      skipTools.length === 0 ||
      skipTools.length > 200 ||
      Array.from({ length: skipTools.length }, (_, i) => skipTools.charCodeAt(i)).some(
        (code) => code < 32,
      ))
  ) {
    io.stderr.write(
      `kawal: --skip-tools needs --no-sandbox, can't be used with --disposable-vm, and takes one line of text (at most 200 characters)\n\n${USAGE}`,
    );
    return EXIT.usage;
  }
  if (disposableVm && parsed.values['sandbox-image'] !== undefined) {
    io.stderr.write(`kawal: --sandbox-image can't be used with --disposable-vm\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (parsed.values['sandbox-image'] !== undefined && !parsed.values.sandbox) {
    io.stderr.write(`kawal: --sandbox-image can't be used with --no-sandbox\n\n${USAGE}`);
    return EXIT.usage;
  }

  const reviewInputFile =
    parsed.values['review-input'] === undefined
      ? undefined
      : path.resolve(io.cwd, parsed.values['review-input']);
  if (reviewInputFile !== undefined && parsed.values.base === undefined) {
    io.stderr.write(`kawal: --review-input needs --base\n\n${USAGE}`);
    return EXIT.usage;
  }

  const scope = parsed.values.scope ?? 'change';
  if (scope !== 'change' && scope !== 'repository') {
    io.stderr.write(`kawal: --scope must be change or repository

${USAGE}`);
    return EXIT.usage;
  }
  if (scope === 'repository' && parsed.values.base === undefined) {
    io.stderr.write(`kawal: --scope repository needs --base

${USAGE}`);
    return EXIT.usage;
  }
  if (parsed.values['structure-cache'] !== undefined && scope !== 'repository') {
    io.stderr.write(`kawal: --structure-cache needs --scope repository

${USAGE}`);
    return EXIT.usage;
  }
  const structureCache =
    parsed.values['structure-cache'] === undefined
      ? undefined
      : path.resolve(io.cwd, parsed.values['structure-cache']);

  try {
    const snapshotDir = await currentSnapshotDir(
      path.resolve(io.cwd, parsed.values['advisories-dir'] ?? defaultAdvisoriesDir()),
    );
    if (snapshotDir === undefined) {
      io.stderr.write(
        'kawal: no advisory snapshot yet, so vulnerable dependencies are not checked. Run `kawal advisories update`.\n',
      );
    }
    // In a disposable VM the machine is the sandbox: no Docker container inside it.
    const sandbox: SandboxOptions | undefined =
      parsed.values.sandbox && !disposableVm
        ? {
            image: parsed.values['sandbox-image'] ?? DEFAULT_ANALYZE_IMAGE,
            dockerEnv: dockerCliEnv(),
            ...(snapshotDir === undefined ? {} : { snapshotDir }),
          }
        : undefined;
    const ignored =
      parsed.values.ignored === undefined
        ? undefined
        : await readIgnored(path.resolve(io.cwd, parsed.values.ignored));
    return await scan(
      path.resolve(io.cwd, directory),
      io,
      sandbox,
      snapshotDir,
      parsed.values.base,
      ignored,
      disposableVm,
      {
        listScope: parsed.values['list-scope'] === true,
        skipTools,
        reviewInput: reviewInputFile,
        wholeRepository: scope === 'repository',
        reviewContext: parsed.values['review-context'] === true,
        structureCache,
        timings: parsed.values.timings === true,
      },
    );
  } catch (error) {
    io.stderr.write(`kawal: ${isKawalError(error) ? `${error.code}: ` : ''}${describe(error)}\n`);
    return EXIT.internalError;
  }
}

async function scan(
  root: string,
  io: CliIo,
  sandbox: SandboxOptions | undefined,
  snapshotDir: string | undefined,
  base: string | undefined,
  ignored: readonly string[] | undefined,
  disposableVm: boolean,
  extra: {
    readonly listScope: boolean;
    readonly skipTools: string | undefined;
    readonly reviewInput: string | undefined;
    readonly wholeRepository: boolean;
    readonly reviewContext: boolean;
    readonly structureCache: string | undefined;
    readonly timings?: boolean;
  },
): Promise<number> {
  // Where the scan's time goes (NFR-09): the CLI may read the clock; the analyzers get none.
  const timings = extra.timings === true ? stepTimings(() => performance.now()) : NO_TIMINGS;
  const listing = await timings.time('listFiles', () => listRepoFiles(root));
  for (const entry of listing.skipped) {
    io.stderr.write(`kawal: skipped ${entry} (symbolic link or unsupported name)\n`);
  }

  // A change is judged by the policy of its base (FR-APP-08): a pull request can't loosen the
  // policy it is checked against. Its own .kawal.yml edits apply after merge.
  const delta =
    base === undefined ? undefined : await timings.time('gitDelta', () => gitDelta(root, base));
  const configTexts = new Map<string, string>();
  if (delta === undefined) {
    for (const name of CONFIG_FILES.filter((file) => listing.files.includes(file))) {
      configTexts.set(name, await readFile(path.join(root, name), 'utf8'));
    }
  } else {
    for (const [name, content] of await readFilesAt(root, delta.baseCommit, CONFIG_FILES)) {
      configTexts.set(name, content.toString('utf8'));
    }
    const changedConfig = CONFIG_FILES.filter((name) => delta.changed.includes(name));
    if (changedConfig.length > 0) {
      io.stderr.write(
        `kawal: this change edits ${changedConfig.join(' and ')}; the base's policy is used, and the edits apply after merge.\n`,
      );
    }
  }
  const found = [...configTexts.keys()];
  if (found.length > 1) {
    io.stderr.write(`kawal: found both ${found.join(' and ')}; keep one.\n`);
    return EXIT.config;
  }
  const configSource = found[0] ?? null;
  let config: KawalConfig = DEFAULT_CONFIG;
  if (configSource !== null) {
    const result = parseConfig(configTexts.get(configSource) ?? '');
    if (!result.ok) {
      io.stderr.write(`kawal: ${configSource} is invalid:\n`);
      for (const issue of result.error) {
        io.stderr.write(`  ${issue.path || '/'}: ${issue.message}\n`);
      }
      return EXIT.config;
    }
    config = result.value;
  }

  // Fetch stage done (local checkout); the analyze stage runs here or in the sandbox.
  // The merge base's run and the change's share one advisory snapshot (NFR-04).
  const sharedAdvisories: { index?: Promise<AdvisoryIndex> } = {};
  const run = async (
    at: string,
    job: AnalyzeJob,
    pendingDelta?: Promise<NonNullable<AnalyzeJob['delta']>>,
  ): Promise<ScanResult> => {
    const mapWanted = job.wholeRepository === true;
    // The merge base's run is timed apart from the change's own.
    const stepTimes = at === root ? timings : timings.scoped('base.');
    if (sandbox !== undefined) {
      // The Docker stage is timed as one step: its analyzers run in the container.
      return stepTimes.time('sandbox', () =>
        analyzeInSandbox(at, job, {
          ...sandbox,
          ...(mapWanted && extra.structureCache !== undefined
            ? { structurePack: extra.structureCache }
            : {}),
        }),
      );
    }
    if (!disposableVm) {
      return withPack(extra.structureCache, mapWanted, (pack) =>
        analyze(job, {
          root: at,
          ...(snapshotDir === undefined ? {} : { snapshotDir }),
          ...(extra.skipTools === undefined ? {} : { skipToolsReason: extra.skipTools }),
          ...(pack === undefined ? {} : { structureStore: pack }),
          ...(pendingDelta === undefined ? {} : { pendingDelta }),
          sharedAdvisories,
          timings: stepTimes,
        }),
      );
    }
    // The same analyzers as in the analyze image, run here: this VM exists for this scan only.
    const tempDir = await mkdtemp(path.join(tmpdir(), 'kawal-stage-'));
    try {
      return await withPack(extra.structureCache, mapWanted, (pack) =>
        analyze(job, {
          root: at,
          ...(snapshotDir === undefined ? {} : { snapshotDir }),
          ...(pack === undefined ? {} : { structureStore: pack }),
          ...(pendingDelta === undefined ? {} : { pendingDelta }),
          sharedAdvisories,
          timings: stepTimes,
          image: { gitleaks: IMAGE_GITLEAKS, opengrep: IMAGE_OPENGREP, tempDir },
        }),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  };
  // The AI review's context (FR-AI-15): what the change adds, and the documentation to search.
  let patch: string | undefined;
  if (extra.reviewInput !== undefined && delta !== undefined) {
    patch = await timings
      .time('gitPatch', () => gitPatch(root, delta.mergeBase, 8))
      .catch(() => undefined);
  }
  const touched = new Set(delta?.changed);
  const job: AnalyzeJob = {
    files: listing.files,
    config,
    configSource,
    advisories: snapshotDir !== undefined,
    ...(ignored === undefined ? {} : { ignored }),
    ...(extra.reviewContext && patch !== undefined
      ? {
          reviewContext: {
            // Capped to the stage's list limit, so a huge repository loses context, not the scan.
            identifiers: changedIdentifiers(patch).slice(0, 5000),
            docFiles: listing.files
              .filter((file) => isDocPath(file) && !touched.has(file))
              .slice(0, 5000),
          },
        }
      : {}),
  };
  if (extra.listScope) {
    // What a scan would check: the changed files with --base, else every file, after `paths`.
    const candidates =
      delta === undefined
        ? listing.files
        : delta.changed.filter((file) => job.files.includes(file));
    const scope = filterPaths(candidates, config.paths?.include, config.paths?.exclude);
    io.stdout.write(`${JSON.stringify({ files: scope })}\n`);
    return EXIT.ok;
  }
  const scanned =
    delta === undefined || base === undefined
      ? { result: await run(root, job), baseResult: undefined }
      : await scanDelta(root, base, delta, job, run, io, extra.wholeRepository, timings, {
          // In this process the two runs can overlap; a Docker stage gets its delta as data.
          concurrent: sandbox === undefined && availableParallelism() > 1,
        });
  const { baseResult, result } = scanned;
  for (const note of [
    ...coverageNotes(result.analyzers),
    ...notAnalyzedNotes(result.notAnalyzed),
    ...baseTooLargeNotes(baseResult?.notAnalyzed, result.notAnalyzed, new Set(job.files)),
  ]) {
    io.stderr.write(`${note}\n`);
  }
  if (extra.reviewInput !== undefined && delta !== undefined) {
    // Secret lines are hidden using the secrets scan of both sides; without it, nothing is written
    // and the AI review is reported unavailable (SEC-12).
    if (!secretsScanned(result) || (baseResult !== undefined && !secretsScanned(baseResult))) {
      io.stderr.write(
        'kawal: no review input written: the secrets scan did not run, so secret lines could not be hidden.\n',
      );
    } else {
      // The review input is extra (FR-AI-04): failing to build or write it never changes the
      // verdict or exit code. No file is left, so the control plane reports the AI review unavailable.
      try {
        const input = await timings.time('reviewInput', async () =>
          buildChangeReviewInput({
            root,
            delta,
            patch: patch ?? (await gitPatch(root, delta.mergeBase, 8)),
            ...(result.facts?.reviewContext === undefined
              ? {}
              : { context: result.facts.reviewContext }),
            result,
            baseResult,
            config,
            onDisk: new Set(job.files),
          }),
        );
        await writeReviewInput(extra.reviewInput, input);
      } catch (error) {
        await rm(extra.reviewInput, { force: true }).catch(() => undefined);
        io.stderr.write(
          `kawal: could not write the review input (${error instanceof Error ? error.message : String(error)}); the scan result is unaffected.\n`,
        );
      }
    }
  }
  // The context is for the review input only: the printed result stays what it was.
  const printed: ScanResult =
    result.facts?.reviewContext === undefined
      ? result
      : { ...result, facts: omitContext(result.facts) };
  // Sorted keys and fixed formatting: the same checkout gives byte-identical output.
  const canonical = JSON.parse(toCanonicalJson(printed as unknown as JsonValue)) as unknown;
  io.stdout.write(`${JSON.stringify(canonical, null, 2)}\n`);
  if (extra.timings === true) {
    // Durations only: no paths, file contents or findings (NFR-09).
    io.stderr.write(`kawal: timings ${timings.toJson()}\n`);
  }
  return gateVerdict(result, io);
}

/**
 * A scan of only what changed since `base` (FR-COST-01, FR-SCA-04, FR-SEC-01): the changed files
 * at HEAD (as on disk), and the same files at the merge base, copied into a temporary folder and
 * scanned the same way to tell new findings from ones that were already there. Files that only
 * moved or are affected through calls aren't followed yet (that needs M2's call graph).
 */
export async function scanDelta(
  root: string,
  base: string,
  delta: Delta,
  job: AnalyzeJob,
  run: (
    at: string,
    job: AnalyzeJob,
    pendingDelta?: Promise<NonNullable<AnalyzeJob['delta']>>,
  ) => Promise<ScanResult>,
  io: CliIo,
  /** ADR-019: the change's own run also builds the whole repository's structure. */
  wholeRepository = false,
  timings: StepTimings = NO_TIMINGS,
  options: {
    /** Run the merge base's side and the change's side at the same time (NFR-04). */
    readonly concurrent?: boolean;
  } = {},
): Promise<{ readonly result: ScanResult; readonly baseResult: ScanResult | undefined }> {
  const onDisk = new Set(job.files);
  const changed = delta.changed.filter((file) => onDisk.has(file));
  io.stderr.write(
    `kawal: scanning ${String(changed.length)} changed file${changed.length === 1 ? '' : 's'} since ${delta.mergeBase.slice(0, 12)} (merge base with ${/^[0-9a-f]{40,64}$/u.test(base) ? base.slice(0, 12) : base}).\n`,
  );
  // The unchanged manifests and lockfiles of the projects the change touches: a change to a
  // lockfile alone still resolves its project, at HEAD and at the merge base alike (FR-SCA-04).
  const touched = new Set(delta.changed);
  const companions = dependencyCompanions(
    changed,
    job.files.filter((file) => !touched.has(file)),
  );
  const baseDir = await mkdtemp(path.join(tmpdir(), 'kawal-base-'));
  let baseRun: Promise<ScanResult | undefined> = Promise.resolve(undefined);
  try {
    // The same split on both sides: files in a folder of installed dependencies are read by no
    // check and only recorded. At the head they are found on disk; at the merge base, in git.
    const written = await writeFilesAt(root, delta.mergeBase, delta.changed, baseDir);
    const before = written.filter((file) => !isVendoredPath(file));
    const baseVendored = written.filter(isVendoredPath);
    const vendored = await listVendoredFiles(root, delta.changed);
    const baseCompanions = await writeFilesAt(root, delta.mergeBase, companions, baseDir);
    // The base run reads the changed files alone: the whole-repository pass is the head's.
    baseRun =
      written.length === 0
        ? Promise.resolve(undefined)
        : run(baseDir, {
            ...job,
            files: before,
            dependencyContext: baseCompanions,
            ...(baseVendored.length === 0 ? {} : { vendoredFiles: baseVendored }),
          });
    // Git blob IDs let a cached file be found without reading it (the stage gets them in the job).
    const contentIds = wholeRepository
      ? await timings.time('blobIds', () => cleanBlobIds(root))
      : undefined;
    const headJob: AnalyzeJob = {
      ...job,
      ...(contentIds === undefined
        ? {}
        : {
            wholeRepository: true as const,
            repositoryFiles: job.files,
            contentIds: Object.fromEntries(
              job.files.flatMap((file) => {
                const id = contentIds.get(file);
                return id === undefined ? [] : [[file, id] as const];
              }),
            ),
          }),
      files: changed,
      dependencyContext: companions,
      ...(vendored.length === 0 ? {} : { vendoredFiles: vendored }),
    };
    const headDelta = baseRun.then((old) => deltaFromBase(old, delta, io));
    let result: ScanResult;
    if (options.concurrent === true) {
      // The change's analyzers start now; the delta is awaited where the scan reads it. Marked
      // handled here so a failed base run fails the scan through that await, not as a crash.
      headDelta.catch(() => undefined);
      result = await run(root, headJob, headDelta);
    } else {
      result = await run(root, { ...headJob, delta: await headDelta });
    }
    // An analyze image older than this CLI ignores the delta and would mark every finding baseline.
    if (result.delta?.mergeBase !== delta.mergeBase) {
      throw new KawalError(
        'SANDBOX_IMAGE_OUTDATED',
        "The analyze image doesn't support --base: it is probably older than this CLI. Rebuild it with `pnpm images:build`.",
      );
    }
    return { result, baseResult: await baseRun };
  } finally {
    // The base run reads from baseDir until it is done, whatever happened to the change's run.
    await baseRun.catch(() => undefined);
    await rm(baseDir, { recursive: true, force: true });
  }
}

/**
 * What the change's run needs from the merge base's (FR-AUTH-05, FR-DIFF-01, B11, I3): the
 * fingerprints found there, the analyzers that failed there, the routes, call graph and packages,
 * and the base findings of renamed files.
 */
function deltaFromBase(
  old: ScanResult | undefined,
  delta: Delta,
  io: CliIo,
): NonNullable<AnalyzeJob['delta']> {
  const baseline: string[] = [];
  let baseRoutes: Route[] = [];
  let baseFacts: NonNullable<AnalyzeJob['delta']>['baseFacts'] = {};
  // Analyzers that failed on the base side (B11).
  const baselineUnknown: string[] = [];
  if (old !== undefined) {
    baseline.push(...old.findings.map((finding) => finding.fingerprint));
    // B11: an analyzer that failed on the base side found nothing there, which proves nothing.
    // Without this, everything it finds at HEAD would look new and could block the pull request
    // for code that was already there. Its findings are marked baseline instead (the schema has
    // no "unknown" status), and a note says so.
    for (const info of old.analyzers ?? []) {
      if (info.status === 'failed') {
        baselineUnknown.push(info.id);
        io.stderr.write(
          `kawal: the ${info.id} analyzer failed on the base side, so its findings are not marked new (${info.reason ?? 'unknown error'}).\n`,
        );
      }
    }
    // The routes the base scan found: what the change is compared with for removed guards.
    baseRoutes = (old.facts?.routes ?? []).map((route) => ({ ...route }));
    // The rest of what the base side of the facts diff needs. Packages that were cut at the limit
    // are left out: a partial list would make every other package look added.
    const { callGraph, dependencies } = old.facts ?? {};
    baseFacts = {
      ...(callGraph === undefined
        ? {}
        : {
            callGraph: {
              truncated: callGraph.truncated,
              functions: callGraph.functions,
              calls: callGraph.calls,
              entries: callGraph.entries,
            },
          }),
      ...(dependencies === undefined || dependencies.truncated
        ? {}
        : { dependencies: dependencies.packages }),
    };
  }
  // I3: what the base scan found in the files this change renamed, so the same findings at the new
  // paths are not called new. A finding is the same when its rename key (its fingerprint inputs
  // without the path) is.
  const renamedFrom = new Map(delta.renames.map((rename) => [rename.from, rename.to]));
  const moves = (old?.findings ?? []).flatMap((finding) => {
    const to = renamedFrom.get(finding.location.file);
    const renameKey = (finding.evidence[0].data as { renameKey?: unknown }).renameKey;
    return to !== undefined && typeof renameKey === 'string'
      ? [{ from: finding.location.file, to, renameKey, fingerprint: finding.fingerprint }]
      : [];
  });
  return {
    mergeBase: delta.mergeBase,
    baseline: baseline.toSorted(),
    ...(moves.length === 0 ? {} : { moves }),
    ...(baselineUnknown.length === 0 ? {} : { baselineUnknown: baselineUnknown.toSorted() }),
    baseRoutes,
    baseFacts,
    changedLines: delta.lines,
  };
}

/** `kawal report <scan.json>`: the review report (FR-RPT-01) for a scan result, on stdout. */
async function runReport(
  file: string,
  values: {
    readonly label?: string | undefined;
    readonly 'max-chars'?: string | undefined;
    readonly verbose?: boolean | undefined;
    readonly out?: string | undefined;
  },
  io: CliIo,
): Promise<number> {
  const maxChars = values['max-chars'] === undefined ? undefined : Number(values['max-chars']);
  if (maxChars !== undefined && (!Number.isInteger(maxChars) || maxChars < 1000)) {
    io.stderr.write('kawal: --max-chars must be a whole number of at least 1000\n');
    return EXIT.usage;
  }
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    io.stderr.write(`kawal: cannot read ${file} as JSON: ${describe(error)}\n`);
    return EXIT.usage;
  }
  const checked = validateScanResult(data);
  if (!checked.ok) {
    io.stderr.write(
      `kawal: ${file} is not a scan result: ${checked.error[0]?.message ?? 'invalid'}\n`,
    );
    return EXIT.usage;
  }
  const generatedAt = new Date().toISOString();
  const { markdown, cut } = renderReview({
    result: checked.value,
    label: values.label ?? 'the working tree',
    generatedAt,
    status: statusLine({ state: 'ai_off' }),
    ...(maxChars === undefined ? {} : { maxChars }),
  });
  if (cut.length > 0) {
    io.stderr.write(`kawal: report cut to fit the size limit: ${cut.join(', ')}\n`);
  }
  const text =
    values.verbose === true
      ? renderAudit({
          result: checked.value,
          label: values.label ?? 'the working tree',
          generatedAt,
          reviewCut: cut,
        })
      : markdown;
  if (values.out === undefined) {
    io.stdout.write(text);
  } else {
    await writeFile(path.resolve(io.cwd, values.out), text, 'utf8');
  }
  return EXIT.ok;
}

/** Reads `--ignored`: a JSON list of fingerprints. Throws `IGNORED_INVALID`. */
async function readIgnored(file: string): Promise<string[]> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new KawalError('IGNORED_INVALID', `Cannot read ${file} as JSON.`, { cause: error });
  }
  if (!isFingerprintList(data)) {
    throw new KawalError('IGNORED_INVALID', `${file} must be a JSON list of finding fingerprints.`);
  }
  return data;
}

/** The checks this CLI runs; a result from an older analyze image may lack some. */
const EXPECTED_ANALYZERS = ['dependencies', 'injection', 'secrets', 'taint'];

/**
 * What a result didn't check, as lines for stderr, so a partial result isn't taken for a clean
 * one: analyzers that failed or were skipped, and checks the analyze image didn't run at all.
 */
export function coverageNotes(analyzers: ScanResult['analyzers']): string[] {
  const rebuild = 'it is probably older than this CLI. Rebuild it with `pnpm images:build`.';
  if (analyzers === undefined) {
    return [
      `kawal: the analyze image didn't report which checks it ran, so some (such as secrets) may be missing: ${rebuild}`,
    ];
  }
  const notes = EXPECTED_ANALYZERS.filter((id) => !analyzers.some((a) => a.id === id)).map(
    (id) => `kawal: ${id} not checked: the analyze image doesn't run this check; ${rebuild}`,
  );
  for (const analyzer of analyzers) {
    const reason = (analyzer.reason ?? 'no reason given').replace(/\.$/, '');
    if (analyzer.status === 'failed') {
      notes.push(`kawal: ${analyzer.id} check failed, so findings may be missing: ${reason}.`);
    } else if (analyzer.status === 'skipped' && analyzer.id !== 'dependencies') {
      // A skipped dependency check is reported before the scan, with the command that fixes it.
      notes.push(`kawal: ${analyzer.id} not checked: ${reason}.`);
    }
  }
  return notes;
}

/** Paths are repository-controlled: control and format characters (escape codes, newlines) become "?". */
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}]/gu;

/**
 * One note per reason for the changed files the code checks did not read, each naming at most 5
 * of them: minified files still went through the secrets check, files in a folder of installed
 * dependencies went through no check, and files over the size limit were not analyzed (the scan is
 * incomplete).
 */
export function notAnalyzedNotes(notAnalyzed: ScanResult['notAnalyzed']): string[] {
  if (notAnalyzed === undefined) {
    return [];
  }
  const notes: string[] = [];
  const line = (
    reason: 'generated' | 'vendored' | 'too-large',
    count: number | undefined,
    text: string[],
  ) => {
    if (count === undefined) {
      return;
    }
    const named = notAnalyzed.files
      .filter((file) => file.reason === reason)
      .slice(0, 5)
      .map((file) => file.path.replace(UNSAFE_CHARS, '?'));
    const more = count - named.length;
    const list = `${named.length === 0 ? '' : `: ${named.join(', ')}`}${more > 0 ? ` and ${String(more)} more` : ''}`;
    notes.push(`kawal: ${String(count)} ${text[count === 1 ? 0 : 1] ?? ''}${list}.`);
  };
  line('generated', notAnalyzed.counts.generated, [
    'changed minified file was checked for secrets only',
    'changed minified files were checked for secrets only',
  ]);
  line('vendored', notAnalyzed.counts.vendored, [
    'changed file in a folder of installed dependencies was not checked',
    'changed files in a folder of installed dependencies were not checked',
  ]);
  line('too-large', notAnalyzed.counts['too-large'], [
    'changed source file is over 1,000,000 bytes and was not analyzed, so the scan is incomplete',
    'changed source files are over 1,000,000 bytes and were not analyzed, so the scan is incomplete',
  ]);
  return notes;
}

/**
 * A file too large to read at the merge base but readable now: nothing is known about what was
 * there, so its findings count as new (the strict choice). Says so, naming at most 5 files.
 * `present` is the files that exist now: a file the change deleted is not readable now, and is
 * not named.
 */
export function baseTooLargeNotes(
  base: ScanResult['notAnalyzed'],
  head: ScanResult['notAnalyzed'],
  present: ReadonlySet<string>,
): string[] {
  const tooLarge = (side: ScanResult['notAnalyzed']) =>
    (side?.files ?? []).filter((file) => file.reason === 'too-large').map((file) => file.path);
  const now = new Set(tooLarge(head));
  const files = tooLarge(base).filter((path) => present.has(path) && !now.has(path));
  if (files.length === 0) {
    return [];
  }
  const named = files.slice(0, 5).map((path) => path.replace(UNSAFE_CHARS, '?'));
  const more = files.length - named.length;
  return [
    `kawal: ${String(files.length)} ${files.length === 1 ? 'file was' : 'files were'} too large to analyze at the merge base and ${files.length === 1 ? 'is' : 'are'} readable now, so ${files.length === 1 ? 'its findings count' : 'their findings count'} as new: ${named.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}.`,
  ];
}

/**
 * The gate verdict on stderr (FR-PRIO-02): the scan fails, with its own exit code, when any finding
 * is `block` after the policy in .kawal.yml. In a change scan (`--base`) only a new finding counts (D3).
 */
function gateVerdict(result: ScanResult, io: CliIo): number {
  const count = (tier: string) => result.findings.filter((f) => f.tier === tier).length;
  const [block, warn, info] = [count('block'), count('warn'), count('info')];
  // D3: in a change scan only a new finding fails the gate; an existing one is listed only.
  const failing = result.findings.filter((f) => blocksScan(f, result.delta !== undefined)).length;
  const summary = `${String(block)} block, ${String(warn)} warn, ${String(info)} info`;
  if (failing > 0) {
    io.stderr.write(`kawal: gate failed: ${summary}.\n`);
    return EXIT.gateFailed;
  }
  io.stderr.write(`kawal: gate passed: ${summary}.\n`);
  return EXIT.ok;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The facts without the review context, which only the review input carries. */
function omitContext(facts: NonNullable<ScanResult['facts']>): NonNullable<ScanResult['facts']> {
  const rest = { ...facts };
  delete rest.reviewContext;
  return rest;
}
