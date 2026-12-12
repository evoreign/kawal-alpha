import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { CallGraph } from '@kawal/adapter-sdk';
import { compareStrings, isRepoPath, stripHiddenChars } from '@kawal/core';
import type { Finding, ScanFacts } from '@kawal/core';
import {
  changedFunctions,
  cutCode,
  isDocPath,
  planCode,
  REDACTED_LINE,
  selectDocs,
  symbolsOf,
} from '@kawal/review-input';
import type { ReviewContext } from '@kawal/review-input';
import { scanSecrets } from '@kawal/secrets';
import type { GitleaksTool } from '@kawal/secrets';

/** What the host tells the stage about the change, for the context (`--review-context`). */
export interface ReviewContextJob {
  /** Identifiers on the lines the change adds (`changedIdentifiers`). */
  readonly identifiers: readonly string[];
  /** The unchanged documentation files of the repository, to search (`isDocPath`). */
  readonly docFiles: readonly string[];
}

/** The most files read for the context, and the largest one. */
const MAX_DOC_FILES = 80;
const MAX_CODE_FILES = 40;
const MAX_CONTEXT_FILE_BYTES = 200_000;

/** Every place the secrets scan found a secret, per file: the lines to hide. */
export function secretLines(findings: readonly Finding[]): Map<string, Set<number>> {
  const lines = new Map<string, Set<number>>();
  const hide = (file: string, from: number, to: number): void => {
    const set = lines.get(file) ?? new Set<number>();
    for (let n = from; n <= Math.min(to, from + 2000); n += 1) {
      set.add(n);
    }
    lines.set(file, set);
  };
  for (const finding of findings.filter((f) => f.kind === 'secret')) {
    const { file, startLine, endLine } = finding.location;
    hide(file, startLine, endLine);
    for (const evidence of finding.evidence) {
      const others = (evidence.data as Readonly<Record<string, unknown>>).otherLocations;
      for (const other of Array.isArray(others) ? others : []) {
        const at = typeof other === 'string' ? other.lastIndexOf(':') : -1;
        const line = at < 0 ? NaN : Number(String(other).slice(at + 1));
        if (Number.isInteger(line) && line > 0) {
          hide(String(other).slice(0, at), line, line + (endLine - startLine));
        }
      }
    }
  }
  return lines;
}

async function readCandidates(
  root: string,
  files: readonly string[],
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  const realRoot = await realpath(root).catch(() => undefined);
  if (realRoot === undefined) {
    return texts;
  }
  for (const file of files) {
    if (!isRepoPath(file)) {
      continue;
    }
    const full = path.join(root, file);
    try {
      // Never follow a link: a committed symlink must not pull text from outside the checkout.
      const info = await lstat(full);
      const real = await realpath(full);
      const inside = real.startsWith(realRoot + path.sep);
      if (inside && info.isFile() && info.size <= MAX_CONTEXT_FILE_BYTES) {
        const text = await readFile(full, 'utf8');
        if (!text.includes(String.fromCharCode(0))) {
          texts.set(file, text.replaceAll('\r\n', '\n'));
        }
      }
    } catch {
      // A file that cannot be read is not part of the context.
    }
  }
  return texts;
}

const isEnvLike = (file: string): boolean => {
  const name = file.slice(file.lastIndexOf('/') + 1);
  return (
    name === '.env' || name.startsWith('.env.') || name.endsWith('.pem') || name.endsWith('.key')
  );
};

/** The context in the shape of the scan result's facts (mutable lists). */
function facts(context: ReviewContext): NonNullable<ScanFacts['reviewContext']> {
  return {
    docs: [...context.docs],
    code: [...context.code],
    scannedFiles: context.scannedFiles,
    ...(context.skipped === undefined ? {} : { skipped: context.skipped }),
  };
}

/** The text with each hidden line replaced and hidden characters removed. */
function cleaned(text: string, hide: ReadonlySet<number> | undefined): string {
  const lines = text
    .split('\n')
    .map((line, i) => (hide?.has(i + 1) === true ? REDACTED_LINE : line));
  return stripHiddenChars(lines.join('\n')).text;
}

/**
 * Chooses the unchanged documentation and functions the AI review may read (FR-AI-15) and makes
 * them safe to send (SEC-12): the choice runs on the raw text, but only the files the choice uses
 * are scanned for secrets, their secret lines are replaced, and the text that is returned is cut
 * again from the redacted files alone. Without a secrets scan, or if it fails, no text is
 * returned and `skipped` says why. Runs in the stage, which may read the repository.
 */
export async function buildReviewContext(input: {
  readonly root: string;
  readonly job: ReviewContextJob;
  /** The changed files (head), and for each the new-side line ranges the change touched. */
  readonly changed: readonly string[];
  readonly changedLines: Readonly<Record<string, readonly (readonly [number, number])[]>>;
  /** The whole repository's call graphs, when the scan reads the whole repository. */
  readonly graphs: readonly CallGraph[];
  readonly repositoryFiles: ReadonlySet<string>;
  /** Where gitleaks is; without it nothing can be scanned. */
  readonly image: { readonly gitleaks: GitleaksTool; readonly tempDir: string } | undefined;
}): Promise<NonNullable<ScanFacts['reviewContext']>> {
  const { root, job, image } = input;
  const empty = (skipped: string): ReviewContext => ({
    docs: [],
    code: [],
    scannedFiles: 0,
    skipped,
  });
  if (image === undefined) {
    return facts(empty('the secrets scan was not available, so no unchanged file was read'));
  }
  const changedSet = new Set(input.changed);
  const functions = input.graphs.flatMap((g) => g.functions);
  const calls = input.graphs.flatMap((g) => g.calls);
  const edited = changedFunctions(functions, input.changedLines, changedSet);
  const symbols = symbolsOf(
    edited.map((fn) => fn.name),
    job.identifiers,
    input.changed,
  );

  // Phase 1: the choice, on raw text. Nothing of it leaves this function unscanned.
  const docFiles = job.docFiles
    .filter((f) => isDocPath(f) && !changedSet.has(f) && !isEnvLike(f))
    .toSorted(compareStrings)
    .slice(0, MAX_DOC_FILES);
  const rawDocs = await readCandidates(root, docFiles);
  const plan = planCode(functions, calls, edited, changedSet);
  const codeFiles = [...new Set(plan.map((c) => c.fn.file))]
    .filter((f) => input.repositoryFiles.has(f) && !isEnvLike(f))
    .toSorted(compareStrings)
    .slice(0, MAX_CODE_FILES);
  const rawCode = await readCandidates(root, codeFiles);
  const pickedDocs = selectDocs(
    [...rawDocs].map(([file, text]) => ({ file, text })),
    symbols,
  );
  const pickedCode = cutCode(plan, rawCode);
  const used = [
    ...new Set([...pickedDocs.map((d) => d.file), ...pickedCode.map((c) => c.file)]),
  ].toSorted(compareStrings);
  if (used.length === 0) {
    return facts({ docs: [], code: [], scannedFiles: 0 });
  }

  // Phase 2: exactly those files go through the secrets scan; their secret lines are replaced.
  let hidden: Map<string, Set<number>>;
  try {
    const scan = await scanSecrets({
      tool: image.gitleaks,
      tempDir: image.tempDir,
      snapshotRoot: root,
      files: used,
    });
    hidden = secretLines(scan.findings);
  } catch {
    return facts(
      empty('the secrets scan of the context files failed, so no unchanged file was used'),
    );
  }
  const safeDocs = new Map<string, string>();
  const safeCode = new Map<string, string>();
  for (const file of used) {
    const text = rawDocs.get(file) ?? rawCode.get(file);
    if (text === undefined) {
      continue;
    }
    const safe = cleaned(text, hidden.get(file));
    if (rawDocs.has(file) && pickedDocs.some((d) => d.file === file)) {
      safeDocs.set(file, safe);
    }
    if (rawCode.has(file) && pickedCode.some((c) => c.file === file)) {
      safeCode.set(file, safe);
    }
  }
  // Cut again from the redacted files alone: a file that was not scanned cannot appear.
  const docs = selectDocs(
    [...safeDocs].map(([file, text]) => ({ file, text })),
    symbols,
  );
  const code = cutCode(
    plan.filter((c) => safeCode.has(c.fn.file)),
    safeCode,
  );
  return facts({ docs, code, scannedFiles: used.length });
}
