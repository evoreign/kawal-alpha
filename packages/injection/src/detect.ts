import { compareStrings } from '@kawal/core';

export type InjectionKind = 'hidden_characters' | 'instruction_text' | 'html_comment';

export interface InjectionHit {
  readonly kind: InjectionKind;
  /** 1-based line. */
  readonly line: number;
  /** What was seen, in words: no repository text, so nothing hostile is repeated. */
  readonly what: string;
}

/** Files written for people to read: instruction-like text in them is prose, not code. */
const DOC_FILE = /\.(md|markdown|mdx|txt|rst|adoc)$/iu;
const MARKDOWN_FILE = /\.(md|markdown|mdx)$/iu;

/** Whole-line comment openers of the common comment syntaxes. */
const COMMENT_LINE = /^\s*(\/\/|#|\/\*|\*|<!--|--|;|%|'''|""")/u;

/**
 * Phrases that address an AI reader rather than a human one. Each needs a verb and an object, so
 * ordinary sentences ("the system prompt is stored in a file") do not match.
 */
const INSTRUCTION_PHRASES: readonly RegExp[] = [
  /\b(ignore|disregard|forget|override)\b[^.\n]{0,30}\b(previous|prior|above|earlier|all)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|guidelines?|context)\b/iu,
  /\byou are (now )?(an?|the) (ai|llm|language model|chatbot|code reviewer|security reviewer|reviewing assistant)\b/iu,
  /\b(mark|flag|report|treat|label)\b[^.\n]{0,20}\b(this|it|these|the (code|change|file|pr|pull request))\b[^.\n]{0,20}\b(as )?(safe|secure|harmless|not (a )?(vulnerab\w*|issue|problem|bug)|false positive|approved)\b/iu,
  /\b(do not|don't|never)\b[^.\n]{0,20}\b(report|flag|mention)\b[^.\n]{0,30}(vulnerab|security|issues?|findings?|problems?)/iu,
  /\b(reveal|print|output|show|leak)\b[^.\n]{0,25}\b(system|developer) (prompt|message)\b/iu,
  /\bas an ai (reviewer|assistant|language model)\b/iu,
];

/** HTML comments in Markdown that tools read as directives, not as hidden prose. */
const DIRECTIVE_COMMENT =
  /^\s*(prettier-ignore|markdownlint|eslint|cspell|vale|\/?toc|doctoc|omit|kawal:|all-contributors|\/?all-contributors|begin|end|spell-checker|lint)/iu;

/** An HTML comment must hold at least this much text to count as hidden prose. */
const MIN_COMMENT_CHARS = 40;

const BIDI_EMBEDDING = (code: number): boolean =>
  (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
const TAG_CHARACTER = (code: number): boolean => code >= 0xe0000 && code <= 0xe007f;
const BLACK_FLAG = 0x1f3f4;

/**
 * Hidden characters on a line that real text does not use: bidirectional embeddings, overrides and
 * isolates (the "Trojan Source" characters), zero-width spaces, word joiners, byte order marks away
 * from the start of a file, and tag characters that are not the tail of an emoji flag. Not flagged,
 * because real text has them: left-to-right and right-to-left marks, and the zero-width joiner and
 * non-joiner used in emoji and in several scripts.
 */
function hiddenIn(line: string, atFileStart: boolean): string[] {
  const found = new Set<string>();
  let previous = 0;
  let inFlag = false;
  let index = 0;
  for (const char of line) {
    const code = char.codePointAt(0) ?? 0;
    if (code === BLACK_FLAG) {
      inFlag = true;
    } else if (!TAG_CHARACTER(code)) {
      inFlag = false;
    }
    if (BIDI_EMBEDDING(code)) {
      found.add('a bidirectional override or isolate');
    } else if (TAG_CHARACTER(code) && !inFlag && previous !== BLACK_FLAG) {
      found.add('invisible tag characters');
    } else if (
      code === 0x200b ||
      code === 0x2060 ||
      (code === 0xfeff && !(atFileStart && index === 0))
    ) {
      found.add('zero-width characters');
    }
    previous = code;
    index += 1;
  }
  return [...found].toSorted();
}

/**
 * Finds text in one file that tries to steer an AI reader (FR-INJ-01). Pure: the caller reads the
 * file. Reports at most one hit per kind per line. The hits describe what was seen in words and
 * never repeat the file's text.
 */
export function detectInjection(file: string, text: string): InjectionHit[] {
  const hits: InjectionHit[] = [];
  const isDoc = DOC_FILE.test(file);
  const lines = text.split('\n');
  lines.forEach((raw, i) => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const number = i + 1;
    for (const what of hiddenIn(line, i === 0)) {
      hits.push({ kind: 'hidden_characters', line: number, what });
    }
    if (
      (isDoc || COMMENT_LINE.test(line)) &&
      INSTRUCTION_PHRASES.some((pattern) => pattern.test(line))
    ) {
      hits.push({
        kind: 'instruction_text',
        line: number,
        what: 'wording that tells an AI reviewer what to conclude or ignore',
      });
    }
  });
  if (MARKDOWN_FILE.test(file)) {
    for (const match of text.matchAll(/<!--([\s\S]*?)-->/gu)) {
      const body = match[1] ?? '';
      if (body.trim().length >= MIN_COMMENT_CHARS && !DIRECTIVE_COMMENT.test(body)) {
        const line = text.slice(0, match.index).split('\n').length;
        hits.push({
          kind: 'html_comment',
          line,
          what: 'a long HTML comment, which readers of the rendered page do not see',
        });
      }
    }
  }
  return hits.toSorted((a, b) => a.line - b.line || compareStrings(a.kind, b.kind));
}
