import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  compareStrings,
  hashCanonical,
  KawalError,
  normalizeLineEndings,
  sha256Hex,
} from '@kawal/core';
import { runTool, scanCopies } from '@kawal/sandbox';

/** How to run Opengrep and where Kawal's rules are. Paths are absolute (fixed in the image). */
export interface OpengrepTool {
  /** The unpacked Opengrep program (`opengrep.bin`), not its self-extracting launcher. */
  readonly binary: string;
  /** Arguments placed before Opengrep's own. Tests use it to run a fake Opengrep. */
  readonly prefixArgs?: readonly string[];
  /** Kawal's rules: every `<language>/semgrep/` folder beneath it is used. */
  readonly rules: string;
}

/** One Opengrep scan over the files in scope. */
export interface OpengrepRunInput {
  readonly tool: OpengrepTool;
  /** Absolute path of the repository snapshot. */
  readonly snapshotRoot: string;
  /** The files in scope, as repository-relative POSIX paths. */
  readonly files: readonly string[];
  /** An empty, private folder the caller owns and removes afterwards. */
  readonly workDir: string;
  /** Time limit for each Opengrep run. Default 5 minutes. */
  readonly timeoutMs?: number;
  /** Larger files are skipped. Default 1 MB, Opengrep's own limit. */
  readonly maxFileBytes?: number;
  /** Most bytes copied for one run. Default 96 MiB (the stage's `/tmp` holds 256 MiB). */
  readonly batchBytes?: number;
  /**
   * Parallel Opengrep workers. Default 1, the analyze stage's CPU limit: Opengrep counts the
   * host's CPUs, and more workers than allowed CPUs is slower (14 s instead of 6 s for 5,000
   * files) and multiplies memory use.
   */
  readonly jobs?: number;
}

/** Opengrep's raw reports, one per run (untrusted), and where it scanned. */
export interface OpengrepRun {
  readonly reports: readonly unknown[];
  /** The folder of copies Opengrep scanned; report paths are inside it. */
  readonly viewRoot: string;
  /** Copies that don't sit at their own path: path in the view to repository path. */
  readonly renamed: ReadonlyMap<string, string>;
  /**
   * Files in scope that were over `maxFileBytes` and that Opengrep's rules target: they were not
   * read. Repository paths, sorted. Files it has no rule for (data, binaries, lockfiles) are not
   * listed.
   */
  readonly unread: readonly string[];
}

const MIB = 1024 * 1024;
const MAX_REPORT_BYTES = 64 * MIB;
/** Opengrep reads `.semgrepignore` from its working folder; a repository's copy never applies. */
const IGNORE_FILE_NAMES = new Set(['.semgrepignore']);
/** TypeScript extensions Opengrep 1.30.2 doesn't recognize: their copies get `.ts` added. */
const UNRECOGNIZED = /\.(?:mts|cts)$/;

/**
 * Runs Opengrep with Kawal's rules so the repository can't steer it (FR-TAINT-01, Tier 3):
 * - Opengrep scans private copies of exactly the files in scope (`scanCopies`), never the
 *   repository folder: no `.semgrepignore` is copied, and Opengrep runs in `workDir`, which holds
 *   Kawal's own empty `.semgrepignore`. Opengrep reads that file only from its working folder,
 *   and without one it silently skips folders like `test/`, `dist/`, and `vendor/`.
 * - `--disable-nosem` reports code marked `nosemgrep`, `nosem`, or `noopengrep`;
 *   `--no-git-ignore` keeps a `.gitignore` from hiding files; only Kawal's rules are loaded.
 * - `--no-rewrite-rule-ids` keeps rule ids exactly as written; `--taint-intrafile` follows
 *   values between functions of a file.
 * - Opengrep skips `.mts` and `.cts` files, so their copies get `.ts` added (unless that name is
 *   another file in scope); `renamed` maps them back. It also skips any file with a NUL byte, so
 *   NUL bytes in the copies become spaces.
 * - Opengrep's per-file warnings (a file it can parse only in part) don't fail the run: it still
 *   analyzes the parts it understands, and failing would drop every finding over one odd file.
 * - No shell, and an environment with only `HOME` (a private folder in `workDir`, where Opengrep
 *   keeps its log); a time limit; each report is size-capped and deleted once read.
 */
export async function runOpengrep(input: OpengrepRunInput): Promise<OpengrepRun> {
  const maxFileBytes = input.maxFileBytes ?? 1_000_000;
  let workDir: string;
  let dirs: string[];
  try {
    workDir = await realpath(input.workDir);
    dirs = await ruleDirs(input.tool.rules);
    await mkdir(path.join(workDir, 'home'));
    await writeFile(path.join(workDir, '.semgrepignore'), '');
  } catch (error) {
    throw failed('Could not prepare Opengrep.', error);
  }
  if (dirs.length === 0) {
    throw failed(`No rules found in ${input.tool.rules}.`);
  }
  const viewRoot = path.join(workDir, 'view');
  const names = viewNames(input.files);
  const reports: unknown[] = [];
  const oversize = new Set<string>();
  await scanCopies({
    snapshotRoot: input.snapshotRoot,
    files: input.files,
    viewRoot,
    maxFileBytes,
    batchBytes: input.batchBytes ?? 96 * MIB,
    skipNames: IGNORE_FILE_NAMES,
    oversize: (file) => oversize.add(names.get(file) ?? file),
    viewName: (file) => names.get(file) ?? file,
    scan: async (run) => {
      await clearNulBytes(viewRoot).catch((error: unknown) => {
        throw failed('Could not prepare the copies for Opengrep.', error);
      });
      reports.push(await scanView(input, workDir, viewRoot, dirs, maxFileBytes, run));
    },
  });
  const renamed = new Map([...names].map(([file, name]) => [name, file]));
  // A placeholder is empty and sits at its own path. Opengrep lists the paths its rules target
  // under `paths.scanned`, so a placeholder that is listed is a source file left unread.
  const unread = new Set<string>();
  for (const report of reports) {
    for (const scanned of scannedPaths(report)) {
      const name = path.relative(viewRoot, scanned).split(path.sep).join('/');
      if (oversize.has(name)) {
        unread.add(renamed.get(name) ?? name);
      }
    }
  }
  return { reports, viewRoot, renamed, unread: [...unread].toSorted(compareStrings) };
}

/** The `paths.scanned` list of a report (untrusted): strings only, nothing when it is absent. */
function scannedPaths(report: unknown): string[] {
  const paths = (report as { paths?: unknown } | null)?.paths;
  const scanned = (paths as { scanned?: unknown } | null | undefined)?.scanned;
  return Array.isArray(scanned) ? scanned.filter((p): p is string => typeof p === 'string') : [];
}

/**
 * Opengrep silently skips a file with a NUL byte anywhere, even in a comment, so one would hide
 * the whole file. In the copies, NUL bytes become spaces: every line and column stays where it was.
 */
async function clearNulBytes(viewRoot: string): Promise<void> {
  for (const entry of await readdir(viewRoot, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      const bytes = await readFile(file);
      if (bytes.includes(0)) {
        await writeFile(
          file,
          bytes.map((byte) => (byte === 0 ? 0x20 : byte)),
        );
      }
    }
  }
}

/** Copies that need another name for Opengrep to scan them, never one of another file in scope. */
function viewNames(files: readonly string[]): Map<string, string> {
  const inScope = new Set(files);
  const names = new Map<string, string>();
  for (const file of inScope) {
    if (UNRECOGNIZED.test(file) && !inScope.has(`${file}.ts`)) {
      names.set(file, `${file}.ts`);
    }
  }
  return names;
}

/** The Opengrep version, e.g. `1.30.2`. `workDir` is a private folder for its `HOME`. */
export async function opengrepVersion(tool: OpengrepTool, workDir: string): Promise<string> {
  const home = path.join(workDir, 'version-home');
  await mkdir(home, { recursive: true });
  const output = await execute(tool, ['--version'], workDir, home, 60_000);
  const version = /^v?(\d+\.\d+\.\d+)\s*$/.exec(output)?.[1];
  if (version === undefined) {
    throw failed('`opengrep --version` printed something other than a version.');
  }
  return version;
}

/**
 * The version of Kawal's rules: SHA-256 (hex) of every rule file's path and contents, so any
 * change to a rule changes it (FR-UX-11). Line endings don't count: a checkout with CRLF gives
 * the same version.
 */
export async function rulesetVersion(rules: string): Promise<string> {
  const entries: [string, string][] = [];
  for (const dir of await ruleDirs(rules)) {
    for (const name of (await readdir(dir)).filter(isRuleFile).toSorted(compareStrings)) {
      const relative = path.relative(rules, path.join(dir, name)).split(path.sep).join('/');
      const text = normalizeLineEndings(await readFile(path.join(dir, name), 'utf8'));
      entries.push([relative, sha256Hex(text)]);
    }
  }
  return hashCanonical(entries);
}

/** Every `<language>/semgrep/` folder of the rules, sorted. */
async function ruleDirs(rules: string): Promise<string[]> {
  const dirs: string[] = [];
  for (const language of (await readdir(rules, { withFileTypes: true })).toSorted((a, b) =>
    compareStrings(a.name, b.name),
  )) {
    const dir = path.join(rules, language.name, 'semgrep');
    if (
      language.isDirectory() &&
      (await stat(dir).catch(() => undefined))?.isDirectory() === true
    ) {
      dirs.push(dir);
    }
  }
  return dirs;
}

function isRuleFile(name: string): boolean {
  return name.endsWith('.yaml') || name.endsWith('.yml');
}

/** One Opengrep run over the view; returns its parsed report and deletes the report file. */
async function scanView(
  input: OpengrepRunInput,
  workDir: string,
  viewRoot: string,
  dirs: readonly string[],
  maxFileBytes: number,
  run: number,
): Promise<unknown> {
  const reportPath = path.join(workDir, `report-${String(run)}.json`);
  const args = [
    'scan',
    ...dirs.flatMap((dir) => ['--config', dir]),
    '--json',
    '--output',
    reportPath,
    '--disable-version-check',
    '--no-git-ignore',
    '--no-rewrite-rule-ids',
    '--disable-nosem',
    '--taint-intrafile',
    '--max-target-bytes',
    String(maxFileBytes),
    '--jobs',
    String(input.jobs ?? 1),
    '--quiet',
    viewRoot,
  ];
  await execute(
    input.tool,
    args,
    workDir,
    path.join(workDir, 'home'),
    input.timeoutMs ?? 5 * 60 * 1000,
  );
  try {
    const info = await stat(reportPath).catch(() => undefined);
    if (info?.isFile() !== true) {
      throw failed('Opengrep wrote no report.');
    }
    if (info.size > MAX_REPORT_BYTES) {
      throw failed(`The Opengrep report is over ${String(MAX_REPORT_BYTES)} bytes.`);
    }
    try {
      return JSON.parse(await readFile(reportPath, 'utf8'));
    } catch {
      // No cause: a JSON parse error quotes the text around the problem, which may be code.
      throw failed('The Opengrep report is not JSON.');
    }
  } finally {
    await rm(reportPath, { force: true });
  }
}

/** Runs Opengrep without a shell, with only `HOME` set; resolves with its standard output. */
function execute(
  tool: OpengrepTool,
  args: readonly string[],
  cwd: string,
  home: string,
  timeoutMs: number,
): Promise<string> {
  return runTool({
    binary: tool.binary,
    args: [...(tool.prefixArgs ?? []), ...args],
    cwd,
    env: { HOME: home },
    timeoutMs,
    name: 'Opengrep',
    fail: failed,
  });
}

function failed(message: string, cause?: unknown): KawalError {
  return new KawalError('TAINT_SCAN_FAILED', message, cause === undefined ? {} : { cause });
}
