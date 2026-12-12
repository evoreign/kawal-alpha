import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import { KawalError } from '@kawal/core';
import type { Finding } from '@kawal/core';

import { secretFindings } from './findings.ts';
import { gitleaksVersion, runGitleaks } from './gitleaks.ts';
import type { GitleaksTool } from './gitleaks.ts';

/** One secrets scan. */
export interface SecretScanInput {
  readonly tool: GitleaksTool;
  /** Absolute path of the repository snapshot. */
  readonly snapshotRoot: string;
  /** The files in scope, as repository-relative POSIX paths. */
  readonly files: readonly string[];
  /**
   * Where the copies gitleaks scans and its raw reports are kept while they're used. They hold
   * secret values, so this must be a folder that stays inside the sandbox: the stage's in-memory
   * `/tmp`.
   */
  readonly tempDir: string;
  /** Time limit for each gitleaks run. Default 5 minutes. */
  readonly timeoutMs?: number;
}

/** Redacted findings and the gitleaks version that produced them. */
export interface SecretScan {
  readonly version: string;
  readonly findings: readonly Finding[];
}

/**
 * Scans the files in scope for hard-coded secrets (FR-SEC-01) and returns findings that never
 * contain a secret value (FR-SEC-02). The copies and gitleaks' raw reports exist only in a
 * private folder in `tempDir`, which is deleted before this returns, whatever happens. Throws
 * `SECRETS_SCAN_FAILED` or `SECRETS_OUTPUT_INVALID`.
 */
export async function scanSecrets(input: SecretScanInput): Promise<SecretScan> {
  const version = await gitleaksVersion(input.tool);
  const workDir = await mkdtemp(path.join(input.tempDir, 'kawal-secrets-')).catch(
    (error: unknown) => {
      throw new KawalError('SECRETS_SCAN_FAILED', 'Could not create a folder for gitleaks.', {
        cause: error,
      });
    },
  );
  try {
    const run = await runGitleaks({
      tool: input.tool,
      snapshotRoot: input.snapshotRoot,
      files: input.files,
      workDir,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });
    const findings = secretFindings({
      ...run,
      files: new Set(input.files),
      analyzer: `gitleaks@${version}`,
    });
    return { version, findings };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
