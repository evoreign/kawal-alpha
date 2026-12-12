import { readFile, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';

import { KawalError } from '@kawal/core';
import { runTool, scanCopies } from '@kawal/sandbox';

/** How to run gitleaks. Paths are absolute; in the analyze image they are fixed (see apps/cli). */
export interface GitleaksTool {
  readonly binary: string;
  /** Arguments placed before gitleaks' own. Tests use it to run a fake gitleaks. */
  readonly prefixArgs?: readonly string[];
  /** Kawal's pinned config. The repository's own gitleaks configuration is never used. */
  readonly config: string;
  /** An empty file, passed as the ignore list in place of any `.gitleaksignore`. */
  readonly emptyIgnoreFile: string;
}

/** One gitleaks scan over the files in scope. */
export interface GitleaksRunInput {
  readonly tool: GitleaksTool;
  /** Absolute path of the repository snapshot. */
  readonly snapshotRoot: string;
  /** The files in scope, as repository-relative POSIX paths. */
  readonly files: readonly string[];
  /** An empty, private folder the caller owns and removes afterwards. */
  readonly workDir: string;
  /** Time limit for each gitleaks run. Default 5 minutes. */
  readonly timeoutMs?: number;
  /** Larger files are skipped. Default 10 MiB. */
  readonly maxFileBytes?: number;
  /**
   * Most bytes copied for one gitleaks run; more code means more runs. Default 96 MiB, since the
   * stage's in-memory `/tmp` holds 256 MiB. Never below `maxFileBytes`.
   */
  readonly batchBytes?: number;
}

/** gitleaks' raw reports, one per run (untrusted, they hold secret values), and where it scanned. */
export interface GitleaksRun {
  readonly reports: readonly unknown[];
  /** The folder of copies gitleaks scanned; report paths are inside it. */
  readonly viewRoot: string;
}

/** gitleaks loads a `.gitleaksignore` from the folder it scans; such files are never copied. */
const IGNORE_FILE_NAMES = new Set(['.gitleaksignore']);
const MIB = 1024 * 1024;
const MAX_REPORT_BYTES = 64 * MIB;

/**
 * Runs gitleaks (FR-SEC-01) so the repository can't steer it:
 * - gitleaks scans private copies, made in `workDir`, of exactly the files in scope, never the
 *   repository folder itself (`scanCopies` from `@kawal/sandbox`: only regular files inside the
 *   snapshot, in runs that fit the stage's memory). A repository's `.gitleaksignore` is never
 *   copied: gitleaks would otherwise load it from the scanned folder (even with
 *   `--gitleaks-ignore-path`, verified with gitleaks 8.30.1) and drop the secrets it lists.
 * - `--config` forces Kawal's config, so a repository's `.gitleaks.toml` is not used.
 * - `--ignore-gitleaks-allow` reports secrets marked with an inline `gitleaks:allow` comment.
 * - No shell, an empty environment, a time limit; each report is size-capped and deleted once read.
 * The copies and reports hold raw secret values: callers turn the reports into redacted findings
 * at once and remove `workDir`. Error messages never include gitleaks' own output, which isn't
 * covered by the redaction.
 */
export async function runGitleaks(input: GitleaksRunInput): Promise<GitleaksRun> {
  const maxFileBytes = input.maxFileBytes ?? 10 * MIB;
  let workDir: string;
  try {
    workDir = await realpath(input.workDir);
  } catch (error) {
    throw failed('Could not prepare the files for gitleaks.', error);
  }
  const viewRoot = path.join(workDir, 'view');
  const reports: unknown[] = [];
  await scanCopies({
    snapshotRoot: input.snapshotRoot,
    files: input.files,
    viewRoot,
    maxFileBytes,
    batchBytes: input.batchBytes ?? 96 * MIB,
    skipNames: IGNORE_FILE_NAMES,
    scan: async (run) => {
      reports.push(await scanView(input, workDir, viewRoot, maxFileBytes, run));
    },
  });
  return { reports, viewRoot };
}

/** The gitleaks version, e.g. `8.30.1`, as the binary reports it. */
export async function gitleaksVersion(tool: GitleaksTool, timeoutMs = 30_000): Promise<string> {
  const output = await execute(tool, ['version'], undefined, timeoutMs);
  const version = /^v?(\d+\.\d+\.\d+)\s*$/.exec(output)?.[1];
  if (version === undefined) {
    throw failed('`gitleaks version` printed something other than a version.');
  }
  return version;
}

/** One gitleaks run over the view; returns its parsed report and deletes the report file. */
async function scanView(
  input: GitleaksRunInput,
  workDir: string,
  viewRoot: string,
  maxFileBytes: number,
  run: number,
): Promise<unknown> {
  const reportPath = path.join(workDir, `report-${String(run)}.json`);
  const args = [
    'dir',
    viewRoot,
    '--no-banner',
    '--no-color',
    '--config',
    input.tool.config,
    '--gitleaks-ignore-path',
    input.tool.emptyIgnoreFile,
    '--ignore-gitleaks-allow',
    '--max-target-megabytes',
    String(Math.max(1, Math.ceil(maxFileBytes / MIB))),
    '--report-format',
    'json',
    '--report-path',
    reportPath,
    '--exit-code',
    '0',
    '--log-level',
    'error',
  ];
  await execute(input.tool, args, workDir, input.timeoutMs ?? 5 * 60 * 1000);
  try {
    const info = await stat(reportPath).catch(() => undefined);
    if (info?.isFile() !== true) {
      throw failed('gitleaks wrote no report.');
    }
    if (info.size > MAX_REPORT_BYTES) {
      throw failed(`The gitleaks report is over ${String(MAX_REPORT_BYTES)} bytes.`);
    }
    try {
      return JSON.parse(await readFile(reportPath, 'utf8'));
    } catch {
      // No cause: a JSON parse error quotes the text around the problem, which may be a secret.
      throw failed('The gitleaks report is not JSON.');
    }
  } finally {
    await rm(reportPath, { force: true });
  }
}

/** Runs gitleaks without a shell or environment; resolves with its standard output. */
function execute(
  tool: GitleaksTool,
  args: readonly string[],
  cwd: string | undefined,
  timeoutMs: number,
): Promise<string> {
  return runTool({
    binary: tool.binary,
    args: [...(tool.prefixArgs ?? []), ...args],
    ...(cwd === undefined ? {} : { cwd }),
    timeoutMs,
    name: 'gitleaks',
    fail: failed,
  });
}

function failed(message: string, cause?: unknown): KawalError {
  return new KawalError('SECRETS_SCAN_FAILED', message, cause === undefined ? {} : { cause });
}
