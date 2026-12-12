import { spawn } from 'node:child_process';
import path from 'node:path';

import { readFile, rm } from 'node:fs/promises';

import { KawalError, validateScanResult } from '@kawal/core';
import type { ScanResult } from '@kawal/core';
import { parseReviewInput } from '@kawal/review-input';
import type { ReviewInput } from '@kawal/review-input';

import { touchPack } from './structure-pack.ts';

/** Under the data folder; one pack file (`<repository ID>.pack`) per repository. */
export const STRUCTURE_CACHE_FOLDER = 'structure-cache';

/** A scan of a large repository finishes well within this; a stuck one is stopped. */
const SCAN_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** The CLI's exit codes this server understands (apps/cli EXIT). */
const EXIT = { ok: 0, config: 3, gateFailed: 4 } as const;

export interface ScanOutcome {
  readonly result: ScanResult;
  /** True when the gate failed: a finding is `block`. */
  readonly blocked: boolean;
  /** What the CLI said on stderr: what wasn't checked, and the verdict. */
  readonly notes: readonly string[];
  /**
   * The model's input for this change, when the scan was asked for it and wrote one that passes
   * `parseReviewInput` (ADR-016). Absent otherwise; the AI review is then unavailable.
   */
  readonly reviewInput?: ReviewInput;
  /**
   * How long each step of the scan took, in milliseconds (NFR-09): the VM's own steps (`vmCreate`,
   * `upload`, `analyze`, `download`) and the CLI's (`stage`, from its `--timings` line). For logs only.
   */
  readonly timings?: ScanTimings;
}

/** Step durations of one scan, in milliseconds. */
export interface ScanTimings {
  readonly vm?: Readonly<Record<string, number>>;
  readonly stage?: Readonly<Record<string, number>>;
}

/**
 * Runs the Kawal CLI as a separate process with the allowlisted environment, so none of the
 * server's secrets reach it, and returns its exit code, standard output, and messages.
 */
function runCli(
  cliPath: string,
  args: readonly string[],
  env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    let size = 0;
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        child.kill();
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-20_000);
    });
    const timer = setTimeout(() => {
      child.kill();
    }, SCAN_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new KawalError('SCAN_FAILED', 'Could not start the Kawal CLI.', { cause: error }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr });
    });
  });
}

/** How a scan reads the whole repository's structure (ADR-019 step 1). */
export interface StructureScan {
  /** This repository's structure pack (ADR-019 step 2): one file, never shared across repositories. */
  readonly packFile: string;
}

/** The CLI options that turn the whole-repository structure on, with the cache when there is one. */
export function structureArgs(structure: StructureScan | undefined): string[] {
  return structure === undefined
    ? []
    : ['--scope', 'repository', '--structure-cache', structure.packFile];
}

/**
 * What a pull-request scan does about structure under the server's `KAWAL_PR_SCOPE`: nothing under
 * `change`; under `repository`, the pull request's pack in the data folder. Every scan mode gets
 * it: the CLI loads and saves it for a local or Docker scan, and the Railway VM scan uploads it
 * and downloads the updated one (the server validates that before keeping it).
 */
export function structureFor(
  prScope: 'change' | 'repository',
  dataDir: string,
  repositoryId: number,
  pullNumber: number,
): StructureScan | undefined {
  return prScope === 'change'
    ? undefined
    : { packFile: structurePackFile(dataDir, repositoryId, pullNumber) };
}

/**
 * The pack of one pull request (`<repository id>-<pull number>.pack`; the server prunes the
 * folder daily). A pack comes back from a stage that read hostile pull-request content, so it only
 * serves later scans of the same pull request, never another one (ADR-019). Like the rest of the
 * volume's per-repository files, the name carries the repository ID, not the installation ID.
 */
export function structurePackFile(
  dataDir: string,
  repositoryId: number,
  pullNumber: number,
): string {
  return path.join(
    dataDir,
    STRUCTURE_CACHE_FOLDER,
    `${String(repositoryId)}-${String(pullNumber)}.pack`,
  );
}

/** Runs `kawal scan <dir> --base <baseSha>` as a separate process: the same scan users run
 * locally, in the same sandbox (the runner's role in small Self-Hosted installs, ARCHITECTURE
 * §16).
 */
export async function runScanCli(input: {
  readonly cliPath: string;
  readonly dir: string;
  readonly baseSha: string;
  readonly advisoriesDir: string | undefined;
  /** A JSON list of ignored fingerprints (`--ignored`), when there are any. */
  readonly ignoredFile?: string;
  readonly noSandbox: boolean;
  /** With `noSandbox`: skip secrets and code rules, with this reason (`--skip-tools`). */
  readonly skipToolsReason?: string;
  /** Also write the model's input for the change (`--review-input`): the AI review lane is on. */
  readonly reviewInput?: boolean;
  /** With `reviewInput`: also the unchanged documentation and callers (`--review-context`, FR-AI-15). */
  readonly reviewContext?: boolean;
  /** Read the whole repository's structure too (`--scope repository`, ADR-019). */
  readonly structure?: StructureScan;
  readonly env: Record<string, string>;
}): Promise<ScanOutcome> {
  // Outside the checkout, so the scanned repository can't supply or change it.
  const reviewInputFile = input.reviewInput === true ? `${input.dir}.review-input.json` : undefined;
  try {
    const { code, stdout, stderr } = await runCli(
      input.cliPath,
      [
        'scan',
        input.dir,
        '--base',
        input.baseSha,
        ...(input.advisoriesDir === undefined ? [] : ['--advisories-dir', input.advisoriesDir]),
        ...(input.ignoredFile === undefined ? [] : ['--ignored', input.ignoredFile]),
        ...(input.noSandbox ? ['--no-sandbox'] : []),
        ...(input.skipToolsReason === undefined ? [] : ['--skip-tools', input.skipToolsReason]),
        ...(reviewInputFile === undefined ? [] : ['--review-input', reviewInputFile]),
        ...(reviewInputFile !== undefined && input.reviewContext === true
          ? ['--review-context']
          : []),
        ...structureArgs(input.structure),
        '--timings',
      ],
      input.env,
    );
    const text =
      reviewInputFile === undefined
        ? undefined
        : await readFile(reviewInputFile, 'utf8').catch(() => undefined);
    return parseScanOutput(code, stdout, stderr, text);
  } finally {
    if (reviewInputFile !== undefined) {
      await rm(reviewInputFile, { force: true });
    }
    if (input.structure !== undefined) {
      await touchPack(input.structure.packFile);
    }
  }
}

/**
 * The files a scan of this change would check: the changed files in scope, as the base branch's
 * `.kawal.yml` sees them (`kawal scan --list-scope`). Cheap: it reads git only.
 */
export async function listScope(input: {
  readonly cliPath: string;
  readonly dir: string;
  readonly baseSha: string;
  readonly env: Record<string, string>;
}): Promise<string[]> {
  const { code, stdout, stderr } = await runCli(
    input.cliPath,
    ['scan', input.dir, '--base', input.baseSha, '--list-scope', '--no-sandbox'],
    input.env,
  );
  const lines = stderr.split('\n').map((line) => line.replace(/^kawal: /, '').trim());
  if (code === EXIT.config) {
    throw new KawalError(
      'SCAN_CONFIG_INVALID',
      `The base branch's .kawal.yml is invalid: ${lines.filter((l) => l !== '').join(' ')}`,
    );
  }
  let files: unknown;
  try {
    files = (JSON.parse(stdout) as { files?: unknown }).files;
  } catch {
    files = undefined;
  }
  if (code !== EXIT.ok || !Array.isArray(files) || !files.every((f) => typeof f === 'string')) {
    throw new KawalError(
      'SCAN_FAILED',
      `Could not work out what the change touches (exit ${String(code)}): ${errorSummary(lines.filter((l) => l !== '')) || 'no message'}`,
    );
  }
  return files;
}

/** Dependency manifests and lockfiles: what Kawal's own parsers read (no tools needed). */
const DEPENDENCY_FILE =
  /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|requirements[^/]*\.txt|go\.mod|go\.sum)$/;

/** Whether a file is a dependency manifest or lockfile, by its name. */
export function isDependencyFile(file: string): boolean {
  return DEPENDENCY_FILE.test(file.slice(file.lastIndexOf('/') + 1));
}

/**
 * Whether a change needs the sandbox tools (gitleaks and Opengrep): any changed file in scope
 * that is not a dependency file. Returns the reason they can be skipped, or undefined when they
 * are needed (ADR-013). Markdown and other text are not skipped: secrets leak there too; a team
 * that doesn't want them scanned excludes them with `paths.exclude`.
 */
export function reasonToSkipTools(scope: readonly string[]): string | undefined {
  if (scope.length === 0) {
    return 'no changed file is in scope, so there is nothing for them to check';
  }
  return scope.every(isDependencyFile)
    ? 'only dependency files changed, which they do not read'
    : undefined;
}

/**
 * Reads a finished `kawal scan`: its exit code, the JSON result on stdout, and its messages on
 * stderr. Exit 0 or 4 (the gate failed) with a schema-valid result is an outcome; anything else
 * throws `SCAN_CONFIG_INVALID` or `SCAN_FAILED` with the lines that say why. The same rules apply
 * to a scan run here and one run in a Railway Sandbox VM.
 */
export function parseScanOutput(
  code: number | null,
  stdout: string,
  stderr: string,
  reviewInputText?: string,
): ScanOutcome {
  const lines = stderr
    .split('\n')
    .map((line) => line.replace(/^kawal: /, '').trim())
    .filter((line) => line !== '');
  // The `--timings` line is for the log, not a note for the reader.
  const notes = lines.filter((line) => !line.startsWith(TIMINGS_PREFIX));
  const stage = stageTimings(lines.find((line) => line.startsWith(TIMINGS_PREFIX)));
  if (code === EXIT.config) {
    throw new KawalError(
      'SCAN_CONFIG_INVALID',
      `The base branch's .kawal.yml is invalid: ${notes.join(' ')}`,
    );
  }
  if (code !== EXIT.ok && code !== EXIT.gateFailed) {
    throw new KawalError(
      'SCAN_FAILED',
      `The scan failed (exit ${String(code)}): ${errorSummary(notes) || 'no message'}`,
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new KawalError('SCAN_FAILED', 'The scan printed no valid result.');
  }
  const checked = validateScanResult(data);
  if (!checked.ok) {
    throw new KawalError('SCAN_FAILED', 'The scan result breaks its schema.');
  }
  return {
    result: checked.value,
    blocked: code === EXIT.gateFailed,
    notes,
    ...withReviewInput(reviewInputText),
    ...(stage === undefined ? {} : { timings: { stage } }),
  };
}

const TIMINGS_PREFIX = 'timings {';

/**
 * The CLI's step durations from its `timings {...}` line. The line comes from a process that read
 * hostile content, so only a small object of names and whole numbers is kept; anything else is none.
 */
function stageTimings(line: string | undefined): Record<string, number> | undefined {
  let data: unknown;
  try {
    data = JSON.parse(line?.slice(TIMINGS_PREFIX.length - 1) ?? '');
  } catch {
    return undefined;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return undefined;
  }
  const entries = Object.entries(data);
  return entries.length <= 40 &&
    entries.every(
      ([name, ms]) => /^[A-Za-z.]{1,40}$/.test(name) && Number.isSafeInteger(ms) && Number(ms) >= 0,
    )
    ? Object.fromEntries(entries)
    : undefined;
}

/**
 * The model input a scan wrote, if it is valid. Anything wrong with it (not JSON, wrong shape,
 * over the limits, a hidden character) means no input: the AI review is then unavailable and the
 * static result stands, never an error for the scan.
 */
function withReviewInput(text: string | undefined): { reviewInput?: ReviewInput } {
  if (text === undefined) {
    return {};
  }
  try {
    const parsed = parseReviewInput(JSON.parse(text));
    return parsed === undefined ? {} : { reviewInput: parsed };
  } catch {
    return {};
  }
}

/**
 * The lines of the CLI's output that say what went wrong: Kawal's own error codes, and from a
 * crash, the error's name, message, and code (a stack trace's last lines say only "Node.js v24").
 * Falls back to the last three lines.
 */
export function errorSummary(notes: readonly string[]): string {
  const telling = notes.filter((line) =>
    /^[A-Z][A-Z_]+: |\b[A-Za-z]*Error\b|\bcode: '|\bE[A-Z]{3,}\b/.test(line),
  );
  return (telling.length > 0 ? telling.slice(0, 4) : notes.slice(-3)).join(' ');
}
