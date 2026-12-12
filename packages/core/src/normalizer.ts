/** A 1-based, inclusive range of lines. */
export interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

/** What to normalize: a slice of one file. `path` is repository-relative and POSIX-style. */
export interface SliceInput {
  readonly path: string;
  readonly source: string;
  readonly range: LineRange;
}

/**
 * Turns a slice of code into a canonical text that ignores formatting and comments but keeps
 * identifiers and structure, so fingerprints survive unrelated edits (ARCHITECTURE §4.4,
 * FR-COST-03). Each language adapter provides one (ARCHITECTURE §7.1, `normalizer`).
 */
export interface CodeNormalizer {
  normalizeSlice(input: SliceInput): string;
}

/** Converts CRLF and lone CR line endings to LF, so Windows and Unix copies hash the same. */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** Extensions (and extensionless file names) where indentation is part of the code's meaning. */
const INDENTATION_SENSITIVE = new Set([
  '.py',
  '.pyi',
  '.pyw',
  '.yaml',
  '.yml',
  '.coffee',
  '.nim',
  '.hs',
  '.fs',
  '.fsi',
  '.fsx',
  'makefile',
  'gnumakefile',
]);

/**
 * Fallback normalizer for languages without an adapter (coverage tier 3). It can't recognize
 * comments, so it only ignores line endings, blank lines, and runs of whitespace. Indentation
 * is ignored too, except in languages where it changes meaning (Python, YAML, Makefiles, ...).
 */
export const whitespaceNormalizer: CodeNormalizer = {
  normalizeSlice({ path, source, range }) {
    const keepIndent = isIndentationSensitive(path);
    return sliceLines(normalizeLineEndings(source), range)
      .map((line) => {
        const body = line.trim().replace(/\s+/g, ' ');
        return keepIndent && body.length > 0 ? (/^\s*/.exec(line)?.[0] ?? '') + body : body;
      })
      .filter((line) => line.length > 0)
      .join('\n');
  },
};

function isIndentationSensitive(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  return INDENTATION_SENSITIVE.has(dot <= 0 ? name : name.slice(dot));
}

/** The lines in `range` (1-based, inclusive). Throws on an invalid range or one past the end. */
export function sliceLines(text: string, range: LineRange): string[] {
  const { startLine, endLine } = range;
  const lines = text.split('\n');
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > lines.length
  ) {
    throw new RangeError(
      `Invalid line range ${String(startLine)}-${String(endLine)} (${String(lines.length)} lines)`,
    );
  }
  return lines.slice(startLine - 1, endLine);
}
