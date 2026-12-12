import { open, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { filterPaths } from '@kawal/core';
import type { KawalConfig, ScanResult } from '@kawal/core';
import { buildReviewInput, DEFAULT_LIMITS, splitDiff } from '@kawal/review-input';
import type { ChangedFile, ReviewContext, ReviewInput, SecretLocation } from '@kawal/review-input';

import type { Delta } from './delta.ts';

/**
 * Paths whose content tells the reviewer nothing a person could act on: lock files (dependencies are
 * checked by the scan itself), generated and vendored code, minified bundles, source maps and
 * snapshots. They are left out of the review input and listed as skipped.
 */
const NOT_WORTH_REVIEWING = [
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock)$/u,
  /\.min\.(?:js|css)$/u,
  /\.map$/u,
  /\.snap$/u,
  /(?:^|\/)(?:node_modules|vendor|dist|build|__generated__)\//u,
];

export const skipFromReview = (file: string): boolean =>
  NOT_WORTH_REVIEWING.some((pattern) => pattern.test(file));

/** Reads at most `limit` bytes of a file as text; a longer file is the caller's to show by its diff. */
async function readText(file: string, limit: number): Promise<ChangedFile['content']> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer, 0, limit, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Every place a scan found a secret: each secret finding's own lines, and the repeats of the same
 * secret recorded in its evidence (`otherLocations`, `file:line`), each taken to span as many lines
 * as the first one.
 */
export function secretLocations(result: ScanResult): SecretLocation[] {
  const found: SecretLocation[] = [];
  for (const finding of result.findings.filter((f) => f.kind === 'secret')) {
    const { file, startLine, endLine } = finding.location;
    found.push({ path: file, startLine, endLine });
    for (const evidence of finding.evidence) {
      const data: Readonly<Record<string, unknown>> = evidence.data;
      const others = data.otherLocations;
      for (const other of Array.isArray(others) ? others : []) {
        const at = typeof other === 'string' ? other.lastIndexOf(':') : -1;
        const line = at < 0 ? NaN : Number(String(other).slice(at + 1));
        if (Number.isInteger(line) && line > 0) {
          found.push({
            path: String(other).slice(0, at),
            startLine: line,
            endLine: line + (endLine - startLine),
          });
        }
      }
    }
  }
  return found;
}

/**
 * Whether the secrets analyzer (gitleaks) ran in this scan. Without it nothing can be redacted, so
 * no review input is written (SEC-12): unredacted code is never sent to the model.
 */
export function secretsScanned(result: ScanResult): boolean {
  return (result.analyzers ?? []).some((a) => a.tool === 'gitleaks' && a.status === 'ran');
}

/**
 * Builds the model's input for a change scan (FR-AI-04): the diff of the change and each changed
 * file that is in scope, read from the head checkout, with the scan's own results deciding what is
 * hidden (the lines of a secret finding) and what is looked at first (the risk ranking). This runs
 * in the sandbox; the control plane only receives and validates the result.
 */
export async function buildChangeReviewInput(input: {
  readonly root: string;
  readonly delta: Delta;
  readonly patch: string;
  readonly result: ScanResult;
  /** The scan of the base copies of the changed files, when there were any: its secrets are hidden in removed lines. */
  readonly baseResult?: ScanResult | undefined;
  readonly config: KawalConfig;
  readonly onDisk: ReadonlySet<string>;
  /** Unchanged documentation and functions, already through their own secrets scan (FR-AI-15). */
  readonly context?: ReviewContext;
}): Promise<ReviewInput> {
  const inScope = filterPaths(
    input.delta.changed.filter((file) => input.onDisk.has(file)),
    input.config.paths?.include,
    input.config.paths?.exclude,
  );
  // The diff is kept to the files in scope too (deleted files included): an excluded file was not
  // scanned for secrets, so none of its text is sent.
  const scope = new Set(
    filterPaths(input.delta.changed, input.config.paths?.include, input.config.paths?.exclude),
  );
  const diff = splitDiff(input.patch)
    .filter((section) => scope.has(section.path))
    .map((section) => section.text)
    .join('\n');
  const files: ChangedFile[] = [];
  for (const file of inScope) {
    const full = path.join(input.root, file);
    const { size } = await stat(full);
    files.push(
      size > DEFAULT_LIMITS.maxFileBytes
        ? { path: file, content: '', bytes: size }
        : { path: file, content: await readText(full, DEFAULT_LIMITS.maxFileBytes) },
    );
  }
  const risk: Record<string, number> = {};
  for (const area of input.result.facts?.risk?.areas ?? []) {
    risk[area.path] = area.score;
  }
  // Where the scan found secrets: those lines are hidden from the model, the rest is reviewed.
  const secrets = secretLocations(input.result);
  const removedSecrets = input.baseResult === undefined ? [] : secretLocations(input.baseResult);
  return buildReviewInput({
    diff,
    files,
    risk,
    secrets,
    removedSecrets,
    ...(input.context === undefined ? {} : { context: input.context }),
    skip: skipFromReview,
  });
}

/** Writes the review input as JSON for the control plane to read (`--review-input <file>`). */
export async function writeReviewInput(file: string, input: ReviewInput): Promise<void> {
  await writeFile(file, `${JSON.stringify(input)}\n`, 'utf8');
}
