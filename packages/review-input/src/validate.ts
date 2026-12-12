import { stripHiddenChars } from '@kawal/core';

import { DEFAULT_LIMITS, MAX_OTHER_FILES } from './build.ts';
import { CONTEXT_LIMITS } from './context.ts';
import type { ReviewContext } from './context.ts';
import type {
  Limits,
  NotReviewedReason,
  OtherFile,
  OtherFileStatus,
  ReviewChunk,
  ReviewInput,
} from './build.ts';

const REASONS: ReadonlySet<string> = new Set<NotReviewedReason>([
  'binary',
  'skipped',
  'too_large',
  'over_budget',
  'env_file',
]);

const OTHER_STATUSES: ReadonlySet<string> = new Set<OtherFileStatus>([
  'other_chunk',
  'diff_only',
  'not_reviewed',
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isPath = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= 1024;
const cleanText = (value: unknown): value is string =>
  typeof value === 'string' && stripHiddenChars(value).removed.length === 0;

function parseChunk(value: unknown, index: number, limits: Limits): ReviewChunk | undefined {
  if (!isObject(value) || value.index !== index || !isCount(value.chars)) {
    return undefined;
  }
  const { files, diff } = value;
  if (!Array.isArray(files) || !cleanText(diff)) {
    return undefined;
  }
  const parsed: ReviewChunk['files'][number][] = [];
  let size = diff.length;
  for (const file of files as unknown[]) {
    if (!isObject(file) || !isPath(file.path) || typeof file.risk !== 'number') {
      return undefined;
    }
    if (file.numbered !== undefined && !cleanText(file.numbered)) {
      return undefined;
    }
    size += typeof file.numbered === 'string' ? file.numbered.length : 0;
    parsed.push({
      path: file.path,
      risk: file.risk,
      ...(typeof file.numbered === 'string' ? { numbered: file.numbered } : {}),
    });
  }
  // The text itself must fit the limit, whatever `chars` claims; the separators between the
  // chunk's diff sections add at most one character per file.
  if (size > limits.maxChunkChars + parsed.length) {
    return undefined;
  }
  const others = parseOtherFiles(value.otherFiles, value.otherFilesMore);
  if (others === undefined) {
    return undefined;
  }
  return { index, files: parsed, diff, chars: value.chars, ...others };
}

/** The other changed files of a chunk (paths only): at most `MAX_OTHER_FILES`, no hidden character. */
function parseOtherFiles(
  files: unknown,
  more: unknown,
): Pick<ReviewChunk, 'otherFiles' | 'otherFilesMore'> | undefined {
  if (files === undefined && more === undefined) {
    return {};
  }
  if (!Array.isArray(files) || files.length > MAX_OTHER_FILES) {
    return undefined;
  }
  const parsed: OtherFile[] = [];
  for (const file of files as unknown[]) {
    if (
      !isObject(file) ||
      !isPath(file.path) ||
      !cleanText(file.path) ||
      /[\r\n]/u.test(file.path) ||
      typeof file.status !== 'string' ||
      !OTHER_STATUSES.has(file.status)
    ) {
      return undefined;
    }
    parsed.push({ path: file.path, status: file.status as OtherFileStatus });
  }
  if (more !== undefined && !isCount(more)) {
    return undefined;
  }
  return {
    otherFiles: parsed,
    ...(more === undefined || more === 0 ? {} : { otherFilesMore: more }),
  };
}

const isLine = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1;

/** The context block: shape, sizes (the stage's own limits again) and no hidden character. */
function parseContext(value: unknown): ReviewContext | undefined {
  if (!isObject(value) || !Array.isArray(value.docs) || !Array.isArray(value.code)) {
    return undefined;
  }
  if (!isCount(value.scannedFiles) || value.docs.length > 64 || value.code.length > 64) {
    return undefined;
  }
  if (value.skipped !== undefined && (!cleanText(value.skipped) || value.skipped.length > 512)) {
    return undefined;
  }
  let docChars = 0;
  const docs: ReviewContext['docs'][number][] = [];
  for (const d of value.docs as unknown[]) {
    if (
      !isObject(d) ||
      !isPath(d.file) ||
      !isLine(d.startLine) ||
      !isLine(d.endLine) ||
      !cleanText(d.text)
    ) {
      return undefined;
    }
    docChars += d.text.length;
    docs.push({ file: d.file, startLine: d.startLine, endLine: d.endLine, text: d.text });
  }
  let codeChars = 0;
  const code: ReviewContext['code'][number][] = [];
  for (const c of value.code as unknown[]) {
    if (
      !isObject(c) ||
      !isPath(c.file) ||
      !isLine(c.startLine) ||
      !isLine(c.endLine) ||
      (c.role !== 'caller' && c.role !== 'callee') ||
      !cleanText(c.name) ||
      !cleanText(c.reason) ||
      !cleanText(c.text)
    ) {
      return undefined;
    }
    codeChars += c.text.length;
    code.push({
      file: c.file,
      name: c.name,
      role: c.role,
      reason: c.reason,
      startLine: c.startLine,
      endLine: c.endLine,
      text: c.text,
    });
  }
  // The stage cuts to these limits; more than twice that is not the stage's output.
  if (docChars > CONTEXT_LIMITS.docs * 2 || codeChars > CONTEXT_LIMITS.code * 2) {
    return undefined;
  }
  return {
    docs,
    code,
    scannedFiles: value.scannedFiles,
    ...(typeof value.skipped === 'string' ? { skipped: value.skipped } : {}),
  };
}

/**
 * Checks what the sandbox sent back before the control plane builds a prompt from it (FR-AI-04):
 * the shape, the limits, and that no hidden character survived. The sandbox's output is data from
 * a process that read hostile code, so it is validated like every other sandbox output. Returns
 * undefined when anything is wrong; the lane then ends with a reason and the static result stands.
 */
export function parseReviewInput(
  data: unknown,
  limits: Limits = DEFAULT_LIMITS,
): ReviewInput | undefined {
  if (!isObject(data)) {
    return undefined;
  }
  const { chunks, notReviewed, diffOnly, hiddenRemoved, redacted } = data;
  if (
    !Array.isArray(chunks) ||
    chunks.length > limits.maxChunks ||
    !Array.isArray(notReviewed) ||
    !Array.isArray(diffOnly) ||
    !Array.isArray(hiddenRemoved) ||
    !Array.isArray(redacted)
  ) {
    return undefined;
  }
  const parsedChunks: ReviewChunk[] = [];
  for (const [index, chunk] of (chunks as unknown[]).entries()) {
    const parsed = parseChunk(chunk, index, limits);
    if (parsed === undefined) {
      return undefined;
    }
    parsedChunks.push(parsed);
  }
  const missed: ReviewInput['notReviewed'][number][] = [];
  for (const entry of notReviewed as unknown[]) {
    if (
      !isObject(entry) ||
      !isPath(entry.path) ||
      typeof entry.reason !== 'string' ||
      !REASONS.has(entry.reason)
    ) {
      return undefined;
    }
    missed.push({ path: entry.path, reason: entry.reason as NotReviewedReason });
  }
  const hidden: ReviewInput['hiddenRemoved'][number][] = [];
  for (const entry of hiddenRemoved as unknown[]) {
    if (!isObject(entry) || !isPath(entry.path) || !isCount(entry.count)) {
      return undefined;
    }
    hidden.push({ path: entry.path, count: entry.count });
  }
  const hiddenLines: ReviewInput['redacted'][number][] = [];
  for (const entry of redacted as unknown[]) {
    if (!isObject(entry) || !isPath(entry.path) || !isCount(entry.lines)) {
      return undefined;
    }
    hiddenLines.push({ path: entry.path, lines: entry.lines });
  }
  const only = diffOnly as unknown[];
  if (!only.every(isPath)) {
    return undefined;
  }
  let context: ReviewContext | undefined;
  if (data.context !== undefined) {
    context = parseContext(data.context);
    if (context === undefined) {
      return undefined;
    }
  }
  return {
    chunks: parsedChunks,
    ...(context === undefined ? {} : { context }),
    notReviewed: missed,
    diffOnly: only,
    hiddenRemoved: hidden,
    redacted: hiddenLines,
  };
}
