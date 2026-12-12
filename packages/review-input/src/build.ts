import {
  compareNumbers,
  compareStrings,
  normalizeLineEndings,
  stripHiddenChars,
} from '@kawal/core';

import type { ReviewContext } from './context.ts';
import { REDACTED_LINE, redactDiffSection, splitDiff } from './diff.ts';

/** Size limits, each tunable by configuration within an organization's bounds (FR-AI-06). */
export interface Limits {
  /** A changed file larger than this (UTF-8 bytes) is shown by its diff only. */
  readonly maxFileBytes: number;
  /** One model call holds at most this many characters of diff and file text. */
  readonly maxChunkChars: number;
  /** At most this many chunks are reviewed; the rest are named in `notReviewed`. */
  readonly maxChunks: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxFileBytes: 80_000,
  maxChunkChars: 150_000,
  maxChunks: 6,
};

/** A changed file that still exists after the change, as read from the head checkout. */
export interface ChangedFile {
  readonly path: string;
  readonly content: string;
  /**
   * The file's real size in bytes, when `content` was not read in full because the file is too large
   * to hold in memory. Over the limit, the file is shown by its diff only; `content` is then ignored.
   */
  readonly bytes?: number;
}

export interface ReviewInputOptions {
  /** `git diff` of the pull request (merge base to head), already with the context lines wanted. */
  readonly diff: string;
  /** The changed files that exist at the head. A deleted file appears only in the diff. */
  readonly files: readonly ChangedFile[];
  /** Risk score per path (`facts.risk`); a path without one scores 0. Highest first goes first. */
  readonly risk?: Readonly<Record<string, number>>;
  /**
   * Where the scan found secrets (lines of the new version). Those lines are replaced by a placeholder
   * in the file and in the diff, and the rest of the file is still reviewed (SEC-12). A secret value
   * never reaches the model.
   */
  readonly secrets?: readonly SecretLocation[];
  /**
   * Where the scan of the base found secrets (lines of the old version). Removed lines at those
   * numbers are replaced by the placeholder in the diff, so a secret taken out by the change is not
   * sent either (SEC-12).
   */
  readonly removedSecrets?: readonly SecretLocation[];
  /**
   * Unchanged text for the reviewer (FR-AI-15): documentation and related functions, already
   * through the secrets scan. Hidden characters are removed here too.
   */
  readonly context?: ReviewContext;
  /** Paths the caller does not want reviewed (lock files, generated code, minified files). */
  readonly skip?: (path: string) => boolean;
  readonly limits?: Partial<Limits>;
}

/** A secret finding's place: the file, and the lines of its new version that hold the secret. */
export interface SecretLocation {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
}

export type NotReviewedReason = 'binary' | 'skipped' | 'too_large' | 'over_budget' | 'env_file';

export interface ReviewedFile {
  readonly path: string;
  readonly risk: number;
  /** The file's full text with line numbers, or undefined when only the diff is shown. */
  readonly numbered?: string;
}

/** Why a changed file is not among a chunk's own files, as the model is told (FR-AI-04). */
export type OtherFileStatus = 'other_chunk' | 'diff_only' | 'not_reviewed';

/** A file the pull request changes that this chunk does not hold: a path only, never any content. */
export interface OtherFile {
  readonly path: string;
  readonly status: OtherFileStatus;
}

/** At most this many other files are carried per chunk; the rest are only counted. */
export const MAX_OTHER_FILES = 200;

export interface ReviewChunk {
  readonly index: number;
  readonly files: readonly ReviewedFile[];
  /** The diff sections of this chunk's files, in the chunk's order. */
  readonly diff: string;
  /** Characters of diff and file text in this chunk. */
  readonly chars: number;
  /**
   * The pull request's other changed files (paths only, sorted, at most `MAX_OTHER_FILES`), so a
   * chunk's prompt can say a file outside the chunk is part of the same change and reviewed
   * separately. Absent on an input built before this field existed.
   */
  readonly otherFiles?: readonly OtherFile[];
  /** How many more other files there were beyond `otherFiles`. */
  readonly otherFilesMore?: number;
}

export interface ReviewInput {
  readonly chunks: readonly ReviewChunk[];
  /** Files that got no review at all, and why. Never silent (FR-AI-06). */
  readonly notReviewed: readonly { readonly path: string; readonly reason: NotReviewedReason }[];
  /** Files whose full text is left out (too large) so the model sees their diff only. */
  readonly diffOnly: readonly string[];
  /** Hidden characters removed per path: an attempt to steer the reader is worth a mention. */
  readonly hiddenRemoved: readonly { readonly path: string; readonly count: number }[];
  /** Lines replaced by a placeholder because they hold a secret, per path: the model never saw them. */
  readonly redacted: readonly { readonly path: string; readonly lines: number }[];
  /** Unchanged documentation and related functions (FR-AI-15); only when the scan was asked for them. */
  readonly context?: ReviewContext;
}

/** `.env`-like names hold secrets by convention; they are never sent whatever the findings say. */
function isEnvLike(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return (
    name === '.env' || name.startsWith('.env.') || name.endsWith('.pem') || name.endsWith('.key')
  );
}

function linesByPath(locations: readonly SecretLocation[] | undefined): Map<string, Set<number>> {
  const byPath = new Map<string, Set<number>>();
  for (const { path, startLine, endLine } of locations ?? []) {
    const lines = byPath.get(path) ?? new Set<number>();
    for (let n = startLine; n <= Math.min(endLine, startLine + 2000); n += 1) {
      lines.add(n);
    }
    byPath.set(path, lines);
  }
  return byPath;
}

function numberLines(text: string): string {
  return normalizeLineEndings(text)
    .split('\n')
    .map((line, i) => `${String(i + 1).padStart(4)}  ${line}`)
    .join('\n');
}

interface Unit {
  readonly path: string;
  readonly risk: number;
  readonly diff: string;
  readonly numbered: string | undefined;
  readonly size: number;
}

/**
 * Turns a pull request into what the model is shown (FR-AI-04): the diff and each changed file in
 * full with line numbers, cleaned of hidden characters, with secret lines replaced by a placeholder, and split
 * into chunks of whole files, highest risk first. Pure: the caller reads the files and the diff.
 */
export function buildReviewInput(options: ReviewInputOptions): ReviewInput {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const secretLines = linesByPath(options.secrets);
  const removedSecretLines = linesByPath(options.removedSecrets);
  const redacted = new Map<string, number>();
  const risk = options.risk ?? {};
  const byPath = new Map(options.files.map((f) => [f.path, f] as const));
  const contents = new Map(options.files.map((f) => [f.path, f.content] as const));
  const notReviewed = new Map<string, NotReviewedReason>();
  const diffOnly: string[] = [];
  const hidden = new Map<string, number>();
  const clean = (path: string, text: string): string => {
    const result = stripHiddenChars(text);
    const count = result.removed.reduce((n, r) => n + r.count, 0);
    if (count > 0) {
      hidden.set(path, (hidden.get(path) ?? 0) + count);
    }
    return result.text;
  };

  // Every path that appears in the diff or among the files is one unit of review.
  const sections = new Map<string, string>();
  for (const section of splitDiff(normalizeLineEndings(options.diff))) {
    sections.set(section.path, section.text);
  }
  const paths = [...new Set([...sections.keys(), ...contents.keys()])].sort(compareStrings);

  const units: Unit[] = [];
  for (const path of paths) {
    const content = contents.get(path);
    if (isEnvLike(path)) {
      notReviewed.set(path, 'env_file');
    } else if (options.skip?.(path) === true) {
      notReviewed.set(path, 'skipped');
    } else if (content?.includes(String.fromCharCode(0)) === true) {
      notReviewed.set(path, 'binary');
    } else {
      // Secret lines are hidden before anything else is done with the text, in the diff and the file.
      const hide = secretLines.get(path);
      const hideRemoved = removedSecretLines.get(path);
      const hiddenDiff =
        hide === undefined && hideRemoved === undefined
          ? undefined
          : redactDiffSection(sections.get(path) ?? '', hide ?? new Set(), hideRemoved);
      const diff = clean(path, hiddenDiff?.text ?? sections.get(path) ?? '');
      let numbered: string | undefined;
      let hiddenCount = hiddenDiff?.redacted ?? 0;
      if (content !== undefined) {
        const size = byPath.get(path)?.bytes ?? Buffer.byteLength(content, 'utf8');
        if (size > limits.maxFileBytes) {
          diffOnly.push(path);
        } else {
          const lines = normalizeLineEndings(content).split('\n');
          const shown =
            hide === undefined
              ? lines
              : lines.map((line, i) => (hide.has(i + 1) ? REDACTED_LINE : line));
          hiddenCount =
            (hide === undefined ? 0 : lines.filter((_, i) => hide.has(i + 1)).length) +
            (hiddenDiff?.removedRedacted ?? 0);
          numbered = numberLines(clean(path, shown.join('\n')));
        }
      }
      if (hiddenCount > 0) {
        redacted.set(path, hiddenCount);
      }
      if (diff === '' && numbered === undefined) {
        notReviewed.set(path, 'too_large');
      } else {
        units.push({
          path,
          risk: risk[path] ?? 0,
          diff,
          numbered,
          size: diff.length + (numbered?.length ?? 0),
        });
      }
    }
  }
  units.sort((a, b) => compareNumbers(b.risk, a.risk) || compareStrings(a.path, b.path));

  // Fill chunks in risk order. A unit too big for any chunk falls back to its diff alone.
  const groups: Unit[][] = [];
  let used = 0;
  for (const unit of units) {
    let placed = unit;
    if (unit.size > limits.maxChunkChars && unit.numbered !== undefined) {
      placed = { ...unit, numbered: undefined, size: unit.diff.length };
      diffOnly.push(unit.path);
    }
    if (placed.size > limits.maxChunkChars) {
      notReviewed.set(unit.path, 'too_large');
      continue;
    }
    const last = groups[groups.length - 1];
    if (last === undefined || used + placed.size > limits.maxChunkChars) {
      if (groups.length >= limits.maxChunks) {
        notReviewed.set(unit.path, 'over_budget');
        continue;
      }
      groups.push([placed]);
      used = placed.size;
    } else {
      last.push(placed);
      used += placed.size;
    }
  }

  const chunks = groups.map((group, index): ReviewChunk => ({
    index,
    files: group.map((u) => ({
      path: u.path,
      risk: u.risk,
      ...(u.numbered === undefined ? {} : { numbered: u.numbered }),
    })),
    diff: group.map((u) => u.diff).join('\n'),
    chars: group.reduce((n, u) => n + u.size, 0),
  }));
  const context = options.context === undefined ? undefined : cleanContext(options.context);
  const missed = [...notReviewed]
    .map(([path, reason]) => ({ path, reason }))
    .sort((a, b) => compareStrings(a.path, b.path));
  const onlyDiff = [...new Set(diffOnly)].sort(compareStrings);
  return {
    chunks: withOtherFiles(chunks, missed, onlyDiff),
    ...(context === undefined ? {} : { context }),
    notReviewed: missed,
    diffOnly: onlyDiff,
    hiddenRemoved: [...hidden]
      .map(([path, count]) => ({ path, count }))
      .sort((a, b) => compareStrings(a.path, b.path)),
    redacted: [...redacted]
      .map(([path, lines]) => ({ path, lines }))
      .sort((a, b) => compareStrings(a.path, b.path)),
  };
}

/**
 * Gives each chunk the paths of the pull request's other changed files (FR-AI-04): the files of the
 * other chunks, the files left out of the review, and the files shown by diff only. Paths only, no
 * content; hidden characters and line breaks are taken out of a path (it comes from the repository).
 * Sorted by code unit, cut at `MAX_OTHER_FILES`, the rest counted. Pure.
 */
export function withOtherFiles(
  chunks: readonly ReviewChunk[],
  notReviewed: ReviewInput['notReviewed'],
  diffOnly: readonly string[],
): ReviewChunk[] {
  const diffOnlySet = new Set(diffOnly);
  const clean = (path: string): string =>
    stripHiddenChars(path).text.replace(/[\r\n\u2028\u2029]+/gu, ' ');
  return chunks.map((chunk) => {
    const own = new Set(chunk.files.map((f) => f.path));
    const others = new Map<string, OtherFileStatus>();
    for (const other of chunks) {
      if (other.index !== chunk.index) {
        for (const f of other.files) {
          others.set(clean(f.path), diffOnlySet.has(f.path) ? 'diff_only' : 'other_chunk');
        }
      }
    }
    for (const f of notReviewed) {
      // Secret-like and excluded files are never named to the model (FR-AI-04).
      if (f.reason === 'env_file' || f.reason === 'skipped') {
        continue;
      }
      if (!own.has(f.path)) {
        others.set(clean(f.path), 'not_reviewed');
      }
    }
    const sorted = [...others]
      .map(([path, status]): OtherFile => ({ path, status }))
      .sort((a, b) => compareStrings(a.path, b.path));
    return {
      index: chunk.index,
      files: chunk.files,
      diff: chunk.diff,
      chars: chunk.chars,
      otherFiles: sorted.slice(0, MAX_OTHER_FILES),
      ...(sorted.length > MAX_OTHER_FILES
        ? { otherFilesMore: sorted.length - MAX_OTHER_FILES }
        : {}),
    };
  });
}

/** The context with hidden characters removed from every text. */
function cleanContext(context: ReviewContext): ReviewContext {
  const strip = (text: string): string => stripHiddenChars(text).text;
  return {
    docs: context.docs.map((d) => ({ ...d, text: strip(d.text) })),
    code: context.code.map((c) => ({
      ...c,
      name: strip(c.name),
      reason: strip(c.reason),
      text: strip(c.text),
    })),
    scannedFiles: context.scannedFiles,
    ...(context.skipped === undefined ? {} : { skipped: context.skipped }),
  };
}
