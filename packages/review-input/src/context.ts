import { compareNumbers, compareStrings, isHygienePath } from '@kawal/core';

import { splitDiff } from './diff.ts';

/**
 * The context builder (FR-AI-15): unchanged text the reviewer may read next to the diff, in three
 * typed blocks, each capped. Every function here is pure and deterministic: the same inputs give
 * the same bytes, and every list is sorted with an explicit comparator. The caller reads the files
 * and runs the secrets scan; this module only chooses and cuts text it is handed.
 */

/** The three blocks. `removed` is derived from the diff alone; the other two come from the stage. */
export type ContextKind = 'removed' | 'docs' | 'callers';
export const CONTEXT_KINDS: readonly ContextKind[] = ['removed', 'docs', 'callers'];

/** Size limits of the blocks, in characters. The whole context stays under `total`. */
export const CONTEXT_LIMITS = {
  total: 16_384,
  removed: 2_048,
  docs: 6_144,
  code: 8_192,
  /** One excerpt (a paragraph, a function). */
  excerpt: 1_600,
  /** Lines of one function body that are kept. */
  functionLines: 40,
} as const;

/** Paragraphs of a documentation file that name what the change touched. */
export interface ContextDoc {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

/** An unchanged function that calls, or is called by, a changed one. */
export interface ContextCode {
  readonly file: string;
  readonly name: string;
  readonly role: 'caller' | 'callee';
  /** Why it is shown, in one line. */
  readonly reason: string;
  readonly startLine: number;
  readonly endLine: number;
  /** Numbered lines, as in the changed files. */
  readonly text: string;
}

/** What the stage found, already through the secrets scan. */
export interface ReviewContext {
  readonly docs: readonly ContextDoc[];
  readonly code: readonly ContextCode[];
  /** Files of this context that went through the secrets scan. */
  readonly scannedFiles: number;
  /** Why docs and code are empty, when the context could not be built safely. */
  readonly skipped?: string;
}

const lineOf = (text: string): readonly string[] => text.split('\n');
const squash = (text: string): string => text.replace(/\s+/gu, ' ').trim();

// ---- 1. checks the change removed (from the diff alone)

/** A removed line that held a check and has no counterpart among the lines the change adds. */
export interface RemovedCheck {
  readonly file: string;
  /** The line number in the old version of the file. */
  readonly line: number;
  readonly kind: CheckKind;
  readonly text: string;
}

export type CheckKind = 'condition' | 'clamp' | 'throw' | 'auth' | 'validation';

const COMMENT = /^\s*(?:\/\/|#|\*|\/\*|--|<!--)/u;
const CHECKS: readonly { readonly kind: CheckKind; readonly pattern: RegExp }[] = [
  { kind: 'throw', pattern: /\b(?:throw|raise|panic|abort|reject)\b|\bnew\s+\w*Error\b/u },
  { kind: 'clamp', pattern: /\b(?:Math\.)?(?:min|max|clamp)\s*\(/iu },
  {
    kind: 'auth',
    pattern:
      /\b(?:auth\w*|permission\w*|forbidden|unauthori[sz]ed|owner\w*|isAdmin|is_admin|role\w*|can[A-Z]\w*|has[A-Z]\w*Access|ownership|scope\w*)\b/u,
  },
  {
    kind: 'validation',
    pattern:
      /\b(?:valid\w*|verify\w*|assert\w*|require\w*|ensure\w*|sanitiz\w*|check\w*|guard\w*)\s*\(/iu,
  },
  {
    kind: 'condition',
    pattern: /(?:^|[^\w])(?:if|elif|unless|while|when|guard)\b|\?\s*[^?:]+:|&&|\|\|/u,
  },
];

const KEYWORDS = new Set([
  'if', 'else', 'elif', 'return', 'const', 'let', 'var', 'new', 'this', 'true', 'false', 'null',
  'undefined', 'await', 'async', 'function', 'throw', 'raise', 'and', 'or', 'not', 'unless', 'while',
]); // prettier-ignore

function tokensOf(text: string): Set<string> {
  return new Set(
    (text.match(/[A-Za-z_][A-Za-z0-9_]*|\d+/gu) ?? []).filter(
      (t) => !KEYWORDS.has(t.toLowerCase()),
    ),
  );
}

function kindOfLine(text: string): CheckKind | undefined {
  if (COMMENT.test(text) || squash(text).length < 4) {
    return undefined;
  }
  return CHECKS.find((c) => c.pattern.test(text))?.kind;
}

function similar(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) {
    return false;
  }
  let shared = 0;
  for (const t of a) {
    if (b.has(t)) {
      shared += 1;
    }
  }
  return shared / (a.size + b.size - shared) >= 0.5;
}

const HUNK_OLD = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/u;

/**
 * The removed lines of a diff that held a condition, a clamp (`min`, `max`), a `throw`, an access
 * check or a validation call, and have no counterpart among the lines the change adds to the same
 * file: an added line of the same kind with the same identifiers (half or more), or the same text
 * moved. A file whose lines are all removed is a deletion and is left out. Sorted by file and line.
 */
export function findRemovedChecks(diff: string, limit = 40): RemovedCheck[] {
  const found: RemovedCheck[] = [];
  for (const section of splitDiff(diff)) {
    if (isHygienePath(section.path) || section.text.includes('\ndeleted file mode')) {
      continue;
    }
    const removed: { line: number; text: string }[] = [];
    const added: string[] = [];
    let oldLine = 0;
    for (const raw of section.text.split('\n')) {
      const hunk = HUNK_OLD.exec(raw);
      if (hunk?.[1] !== undefined) {
        oldLine = Number(hunk[1]);
      } else if (oldLine > 0) {
        if (raw.startsWith('-')) {
          removed.push({ line: oldLine, text: raw.slice(1) });
          oldLine += 1;
        } else if (raw.startsWith('+')) {
          added.push(raw.slice(1));
        } else if (raw.startsWith(' ')) {
          oldLine += 1;
        }
      }
    }
    const addedText = new Set(added.map(squash));
    const addedByKind = new Map<CheckKind, Set<string>[]>();
    for (const text of added) {
      const kind = kindOfLine(text);
      if (kind !== undefined) {
        addedByKind.set(kind, [...(addedByKind.get(kind) ?? []), tokensOf(text)]);
      }
    }
    for (const { line, text } of removed) {
      const kind = kindOfLine(text);
      if (
        kind === undefined ||
        addedText.has(squash(text)) ||
        (addedByKind.get(kind) ?? []).some((tokens) => similar(tokens, tokensOf(text)))
      ) {
        continue;
      }
      found.push({ file: section.path, line, kind, text: squash(text).slice(0, 200) });
    }
  }
  return found
    .toSorted((a, b) => compareStrings(a.file, b.file) || compareNumbers(a.line, b.line))
    .slice(0, limit);
}

/** The block's lines, cut to the limit (never in the middle of a line). */
function removedLines(checks: readonly RemovedCheck[]): string {
  const out: string[] = [];
  let size = 0;
  for (const c of checks) {
    const line = `- ${c.file} (old line ${String(c.line)}, ${c.kind}): ${c.text}`;
    if (size + line.length + 1 > CONTEXT_LIMITS.removed) {
      break;
    }
    out.push(line);
    size += line.length + 1;
  }
  return out.join('\n');
}

// ---- 2. documentation that names what the change touched

/**
 * Identifiers on the lines a diff adds that look like names of things (camelCase, PascalCase,
 * snake_case, UPPER_CASE; five characters or more), most frequent first, at most `limit`, then
 * sorted. The stage matches them against documentation.
 */
export function changedIdentifiers(diff: string, limit = 150): string[] {
  const counts = new Map<string, number>();
  for (const section of splitDiff(diff)) {
    for (const raw of section.text.split('\n')) {
      if (!raw.startsWith('+') || raw.startsWith('+++') || COMMENT.test(raw.slice(1))) {
        continue;
      }
      for (const id of raw.match(/[A-Za-z_][A-Za-z0-9_]{4,}/gu) ?? []) {
        if (/[a-z][A-Z]|_|^[A-Z][a-z]+[A-Z]|^[A-Z0-9]+$/u.test(id) && !KEYWORDS.has(id)) {
          counts.set(id, (counts.get(id) ?? 0) + 1);
        }
      }
    }
  }
  return [...counts]
    .toSorted((a, b) => compareNumbers(b[1], a[1]) || compareStrings(a[0], b[0]))
    .slice(0, limit)
    .map(([id]) => id)
    .toSorted(compareStrings);
}

const STOP_WORDS = new Set([
  'service', 'handler', 'create', 'update', 'delete', 'request', 'response', 'result', 'error',
  'value', 'values', 'string', 'number', 'async', 'await', 'return', 'const', 'function', 'import',
  'export', 'class', 'interface', 'type', 'types', 'default', 'config', 'context', 'params', 'input',
  'output', 'index', 'false', 'undefined', 'promise', 'array', 'object', 'items', 'list', 'repos',
  'deps', 'logger', 'before', 'after', 'status', 'state', 'check', 'found', 'amount', 'seller',
  'order', 'orders', 'users', 'event', 'events', 'route', 'router', 'routes',
]); // prettier-ignore

/** Lower-case words of an identifier or path (camelCase, snake_case, kebab-case), stemmed. */
function wordsOf(text: string): string[] {
  const spaced = text.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/[^A-Za-z0-9]+/gu, ' ');
  return spaced
    .toLowerCase()
    .split(' ')
    .map((w) => w.replace(/s$/u, ''))
    .filter((w) => w.length >= 5 && !STOP_WORDS.has(w));
}

/** What the change touched, as names to look for in documentation. */
export interface Symbols {
  /** Function and method names of the changed functions (strong match). */
  readonly names: ReadonlySet<string>;
  /** Identifiers on added lines (medium). */
  readonly identifiers: ReadonlySet<string>;
  /** Words of the above and of the changed files' paths (weak; two or more distinct count). */
  readonly words: ReadonlySet<string>;
  /** Words of the changed files' paths only (what an area's documentation is called). */
  readonly pathWords: ReadonlySet<string>;
}

/** The symbols of a change: changed function names, added identifiers and the changed paths. */
export function symbolsOf(
  functionNames: readonly string[],
  identifiers: readonly string[],
  changedFiles: readonly string[],
): Symbols {
  const names = new Set<string>();
  for (const full of functionNames) {
    for (const part of [full, full.slice(full.lastIndexOf('.') + 1)]) {
      if (part.length >= 4 && !STOP_WORDS.has(part.toLowerCase())) {
        names.add(part);
      }
    }
  }
  const ids = new Set(identifiers.filter((id) => !names.has(id)));
  const pathWords = new Set(changedFiles.flatMap((file) => wordsOf(file)));
  const words = new Set([...pathWords, ...[...names, ...ids].flatMap((id) => wordsOf(id))]);
  return { names, identifiers: ids, words, pathWords };
}

const DOC_FILE =
  /(?:^|\/)(?:readme[^/]*|agents\.md|claude\.md|[^/]+\.(?:md|mdx|markdown|rst|adoc))$/iu;
const DOC_DIR = /^(?:docs?|documentation|adr|adrs|rfcs?|architecture|design)\//iu;

/** Whether a repository path is documentation worth searching: prose under `docs/`, a README, AGENTS.md, an ADR. */
export function isDocPath(file: string): boolean {
  if (!DOC_FILE.test(file) || isHygienePath(file)) {
    return false;
  }
  const name = file.slice(file.lastIndexOf('/') + 1).toLowerCase();
  return (
    DOC_DIR.test(file) ||
    name.startsWith('readme') ||
    name === 'agents.md' ||
    name === 'claude.md' ||
    /(?:^|\/)adr[-_ \d]/iu.test(file)
  );
}

interface Paragraph {
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

function paragraphsOf(text: string): Paragraph[] {
  const lines = lineOf(text);
  const out: Paragraph[] = [];
  let start = -1;
  let fenced = false;
  const flush = (end: number): void => {
    if (start >= 0) {
      out.push({
        startLine: start + 1,
        endLine: end + 1,
        text: lines.slice(start, end + 1).join('\n'),
      });
      start = -1;
    }
  };
  for (const [i, line] of lines.entries()) {
    if (/^\s*(?:```|~~~)/u.test(line)) {
      fenced = !fenced;
    }
    if (line.trim() === '' && !fenced) {
      flush(i - 1);
    } else if (start < 0) {
      start = i;
    }
  }
  flush(lines.length - 1);
  return out;
}

/**
 * How a paragraph names the change's symbols: `strong` is 3 per changed function name and 2 per
 * identifier the change adds; `words` counts distinct shared words.
 */
function scoreParagraph(
  text: string,
  symbols: Symbols,
): { readonly strong: number; readonly words: number } {
  const tokens = new Set(text.match(/[A-Za-z_][A-Za-z0-9_]*/gu) ?? []);
  let strong = 0;
  for (const t of tokens) {
    if (symbols.names.has(t)) {
      strong += 3;
    } else if (symbols.identifiers.has(t)) {
      strong += 2;
    }
  }
  const words = [...new Set(wordsOf(text))].filter((w) => symbols.words.has(w)).length;
  return { strong, words };
}

/** A table or a code block: only an exact name makes it worth showing. */
const isStructured = (text: string): boolean =>
  /^\s*(?:```|~~~|\|)/u.test(text) || lineOf(text).every((line) => /^\s*(?:\||$)/u.test(line));

/**
 * The paragraphs of the given documentation files that name the change's symbols, best first until
 * the block's limit, then in file and line order. A file whose own name shares a word with a changed
 * path (`docs/payouts.md` for `instant-payout.ts`) counts as one more shared word. A paragraph
 * qualifies with a changed name or identifier and three points, or with three shared words; a
 * table or a code block only with a name or identifier.
 */
export function selectDocs(
  docs: readonly { readonly file: string; readonly text: string }[],
  symbols: Symbols,
): ContextDoc[] {
  const scored: (ContextDoc & { readonly score: number })[] = [];
  for (const doc of docs) {
    const nameWords = wordsOf(
      doc.file.slice(doc.file.lastIndexOf('/') + 1).replace(/\.[^.]+$/u, ''),
    );
    const bonus = nameWords.some((w) => symbols.pathWords.has(w)) ? 1 : 0;
    for (const p of paragraphsOf(doc.text)) {
      if (lineOf(p.text).every((line) => line.startsWith('#'))) {
        continue; // a heading alone says nothing
      }
      const { strong, words } = scoreParagraph(p.text, symbols);
      const score = strong + words + (strong + words > 0 ? bonus : 0);
      if (strong > 0 ? score >= 3 : !isStructured(p.text) && words + bonus >= 3) {
        const text =
          p.text.length > CONTEXT_LIMITS.excerpt
            ? `${p.text.slice(0, CONTEXT_LIMITS.excerpt)} ...`
            : p.text;
        scored.push({ file: doc.file, startLine: p.startLine, endLine: p.endLine, text, score });
      }
    }
  }
  const chosen: ContextDoc[] = [];
  let size = 0;
  const best = scored.toSorted(
    (a, b) =>
      compareNumbers(b.score, a.score) ||
      compareStrings(a.file, b.file) ||
      compareNumbers(a.startLine, b.startLine),
  );
  for (const p of best) {
    const cost = p.text.length + p.file.length + 24;
    if (size + cost <= CONTEXT_LIMITS.docs) {
      chosen.push({ file: p.file, startLine: p.startLine, endLine: p.endLine, text: p.text });
      size += cost;
    }
  }
  return chosen.toSorted(
    (a, b) => compareStrings(a.file, b.file) || compareNumbers(a.startLine, b.startLine),
  );
}

// ---- 3. callers and callees of the changed functions

/** A function of the call graph. */
export interface FunctionRef {
  readonly id: string;
  readonly file: string;
  readonly name: string;
  readonly startLine: number;
  readonly endLine: number;
}

/** A function to show, before its text is read. */
export interface CodeCandidate {
  readonly fn: FunctionRef;
  readonly role: 'caller' | 'callee';
  readonly reason: string;
}

/** The changed functions: those of changed files whose lines the change touched. */
export function changedFunctions(
  functions: readonly FunctionRef[],
  changedLines: Readonly<Record<string, readonly (readonly [number, number])[]>>,
  changedFiles: ReadonlySet<string>,
): FunctionRef[] {
  return functions.filter((fn) => {
    if (!changedFiles.has(fn.file)) {
      return false;
    }
    const ranges = changedLines[fn.file];
    return ranges === undefined || ranges.some(([a, b]) => a <= fn.endLine && b >= fn.startLine);
  });
}

/** The name of an anonymous function is not a name. */
const readable = (name: string): string => (name.startsWith('(') ? 'a function' : name);

/**
 * The unchanged functions to show for the changed ones: first the callers (the ones that call the
 * most changed functions first), then the functions the changed ones call. Functions in changed
 * files are left out (their text is in the changed files), and so are tests. Sorted and capped.
 */
export function planCode(
  functions: readonly FunctionRef[],
  calls: readonly { readonly from: string; readonly to: string }[],
  changed: readonly FunctionRef[],
  changedFiles: ReadonlySet<string>,
  limit = 40,
): CodeCandidate[] {
  const byId = new Map(functions.map((fn) => [fn.id, fn] as const));
  const changedIds = new Map(changed.map((fn) => [fn.id, fn] as const));
  const usable = (fn: FunctionRef | undefined): fn is FunctionRef =>
    fn !== undefined && !changedFiles.has(fn.file) && !isHygienePath(fn.file);
  const callers = new Map<string, { fn: FunctionRef; of: Set<string> }>();
  const callees = new Map<string, { fn: FunctionRef; of: Set<string> }>();
  for (const { from, to } of calls) {
    const target = changedIds.get(to);
    const source = changedIds.get(from);
    const caller = byId.get(from);
    const callee = byId.get(to);
    if (target !== undefined && usable(caller)) {
      const entry = callers.get(caller.id) ?? { fn: caller, of: new Set<string>() };
      entry.of.add(readable(target.name));
      callers.set(caller.id, entry);
    }
    if (source !== undefined && usable(callee)) {
      const entry = callees.get(callee.id) ?? { fn: callee, of: new Set<string>() };
      entry.of.add(readable(source.name));
      callees.set(callee.id, entry);
    }
  }
  const order = (
    map: Map<string, { fn: FunctionRef; of: Set<string> }>,
    role: 'caller' | 'callee',
  ): CodeCandidate[] =>
    [...map.values()]
      .toSorted(
        (a, b) =>
          compareNumbers(b.of.size, a.of.size) ||
          compareStrings(a.fn.file, b.fn.file) ||
          compareNumbers(a.fn.startLine, b.fn.startLine),
      )
      .map(({ fn, of }) => ({
        fn,
        role,
        reason: `${role === 'caller' ? 'calls' : 'is called by'} ${[...of].toSorted(compareStrings).slice(0, 3).join(', ')}, which this change edits`,
      }));
  return [...order(callers, 'caller'), ...order(callees, 'callee')].slice(0, limit);
}

const DOC_COMMENT = /^\s*(?:\/\/|\/\*|\*|#|"""|--)/u;

function numbered(lines: readonly string[], first: number): string {
  return lines.map((line, i) => `${String(first + i).padStart(4)}  ${line}`).join('\n');
}

/**
 * Cuts each candidate's text from the files it was handed: the function with the comment lines
 * right above it, the first lines when it is long. A callee is kept only when it holds a rule: a
 * comment above it or a check in its body. Callers come first and the block stops at its limit.
 */
export function cutCode(
  candidates: readonly CodeCandidate[],
  texts: ReadonlyMap<string, string>,
): ContextCode[] {
  const out: ContextCode[] = [];
  let size = 0;
  for (const { fn, role, reason } of candidates) {
    const text = texts.get(fn.file);
    if (text === undefined) {
      continue;
    }
    const lines = lineOf(text);
    let first = fn.startLine;
    while (first > 1 && fn.startLine - first < 8 && DOC_COMMENT.test(lines[first - 2] ?? '')) {
      first -= 1;
    }
    const last = Math.min(fn.endLine, first + CONTEXT_LIMITS.functionLines - 1, lines.length);
    const body = lines.slice(first - 1, last);
    if (
      role === 'callee' &&
      first === fn.startLine &&
      !body.some((line) => kindOfLine(line) !== undefined)
    ) {
      continue;
    }
    const shown = numbered(body, first) + (last < fn.endLine ? '\n      ...' : '');
    const cost = shown.length + fn.file.length + reason.length + 40;
    if (shown.length > CONTEXT_LIMITS.excerpt * 3 || size + cost > CONTEXT_LIMITS.code) {
      continue;
    }
    size += cost;
    out.push({
      file: fn.file,
      name: fn.name,
      role,
      reason,
      startLine: first,
      endLine: last,
      text: shown,
    });
  }
  return out;
}

// ---- rendering

/** One block of the prompt: its tag, a line saying what it is, and its body. */
export interface ContextBlock {
  readonly tag: 'removed_checks' | 'repo_docs' | 'related_code';
  readonly about: string;
  readonly body: string;
}

/**
 * The blocks of the chosen kinds for one chunk, as plain text (the prompt fences and wraps them).
 * Empty blocks are left out; the whole stays under `CONTEXT_LIMITS.total`.
 */
export function contextBlocks(
  kinds: readonly ContextKind[],
  chunkDiff: string,
  context: ReviewContext | undefined,
): ContextBlock[] {
  const blocks: ContextBlock[] = [];
  if (kinds.includes('removed')) {
    const body = removedLines(findRemovedChecks(chunkDiff));
    if (body !== '') {
      blocks.push({
        tag: 'removed_checks',
        about:
          'Lines this change removes that held a check (a condition, a limit, a throw, an access check or a validation) with nothing similar added. Ask what each one protected.',
        body,
      });
    }
  }
  if (kinds.includes('docs') && context !== undefined && context.docs.length > 0) {
    blocks.push({
      tag: 'repo_docs',
      about:
        'Paragraphs of the repository documentation (not changed by this pull request) that name what the change touches. They state rules the code is meant to follow.',
      body: context.docs
        .map((d) => `--- ${d.file} lines ${String(d.startLine)}-${String(d.endLine)}\n${d.text}`)
        .join('\n\n'),
    });
  }
  if (kinds.includes('callers') && context !== undefined && context.code.length > 0) {
    blocks.push({
      tag: 'related_code',
      about:
        'Unchanged functions that call, or are called by, the functions this change edits, with the reason each is shown. Their line numbers are not in the changed files; do not report on them.',
      body: context.code
        .map((c) => `--- ${c.file} (${c.role} ${c.name}; it ${c.reason})\n${c.text}`)
        .join('\n\n'),
    });
  }
  let size = 0;
  return blocks.filter((b) => {
    size += b.body.length;
    return size <= CONTEXT_LIMITS.total;
  });
}
