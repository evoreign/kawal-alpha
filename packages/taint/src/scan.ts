import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import { KawalError } from '@kawal/core';
import type { Finding, LineRange } from '@kawal/core';

import { taintFindings } from './findings.ts';
import { interfileFindings } from './interfile.ts';
import type { InterfileGraph } from './interfile.ts';
import type { FileOwner } from './findings.ts';
import { opengrepVersion, rulesetVersion, runOpengrep } from './opengrep.ts';
import type { OpengrepTool } from './opengrep.ts';

/** One taint scan. */
export interface TaintScanInput {
  readonly tool: OpengrepTool;
  /** Absolute path of the repository snapshot. */
  readonly snapshotRoot: string;
  /** The files in scope, as repository-relative POSIX paths. */
  readonly files: readonly string[];
  /**
   * Where the copies Opengrep scans, its reports, and its log are kept while they're used: a
   * folder that stays inside the sandbox (the stage's in-memory `/tmp`).
   */
  readonly tempDir: string;
  /** Normalized code of lines of a file in scope, for fingerprints. */
  readonly normalize: (file: string, range: LineRange) => Promise<string>;
  readonly ownerOf: (file: string) => FileOwner | undefined;
  /** Time limit for each Opengrep run. Default 5 minutes. */
  readonly timeoutMs?: number;
  /**
   * The call graph of the files in scope, when there is one. With it, values are also followed
   * between files (ADR-015).
   */
  readonly callGraph?: () => Promise<InterfileGraph | undefined>;
}

/** Code findings and the versions of Opengrep and of the rules that produced them. */
export interface TaintScan {
  readonly version: string;
  readonly ruleset: string;
  readonly findings: readonly Finding[];
  /** Set when the cross-file pass failed: the single-file findings stand, but the scan is partial. */
  readonly incomplete?: string;
  /**
   * Files in scope over Opengrep's size limit that its rules target, sorted: not read. The scan is
   * still `ok`; the pipeline lists them as not analyzed.
   */
  readonly unread: readonly string[];
}

/**
 * Runs Kawal's rules over the files in scope with Opengrep (FR-TAINT-01, Tier 3) and returns
 * code findings. The copies, reports, and Opengrep's log exist only in a private folder in
 * `tempDir`, which is deleted before this returns, whatever happens. Throws `TAINT_SCAN_FAILED`
 * or `TAINT_OUTPUT_INVALID`.
 */
export async function scanTaint(input: TaintScanInput): Promise<TaintScan> {
  const workDir = await mkdtemp(path.join(input.tempDir, 'kawal-taint-')).catch(
    (error: unknown) => {
      throw new KawalError('TAINT_SCAN_FAILED', 'Could not create a folder for Opengrep.', {
        cause: error,
      });
    },
  );
  try {
    const version = await opengrepVersion(input.tool, workDir);
    const ruleset = await rulesetVersion(input.tool.rules).catch((error: unknown) => {
      throw new KawalError('TAINT_SCAN_FAILED', 'Could not read the rules.', { cause: error });
    });
    const run = await runOpengrep({
      tool: input.tool,
      snapshotRoot: input.snapshotRoot,
      files: input.files,
      workDir,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });
    const findings = await taintFindings({
      ...run,
      files: new Set(input.files),
      analyzer: `opengrep@${version}`,
      ruleset,
      normalize: input.normalize,
      ownerOf: input.ownerOf,
    });
    // Across files, when the call graph is there. A failure here costs these findings only.
    const graph = await input.callGraph?.();
    let incomplete: string | undefined;
    const across =
      graph === undefined
        ? []
        : await interfileFindings({
            tool: input.tool,
            snapshotRoot: input.snapshotRoot,
            files: input.files,
            tempDir: input.tempDir,
            graph,
            existing: findings,
            analyzer: `opengrep@${version}`,
            ruleset,
            normalize: input.normalize,
            ownerOf: input.ownerOf,
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
          }).catch((error: unknown) => {
            // Not swallowed: the scan says its cross-file pass failed, so a finding that is
            // missing is not taken for fixed.
            incomplete = `the cross-file analysis failed: ${error instanceof Error ? error.message : String(error)}`;
            return [];
          });
    return {
      version,
      ruleset,
      findings: [...findings, ...across],
      unread: run.unread,
      ...(incomplete === undefined ? {} : { incomplete }),
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
