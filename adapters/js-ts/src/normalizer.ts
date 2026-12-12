import type { Node } from '@vscode/tree-sitter-wasm';
import { KawalError, normalizeLineEndings, sliceLines } from '@kawal/core';
import type { CodeNormalizer, SliceInput } from '@kawal/core';

import { createJsTsParsers, hasGrammar } from './parsers.ts';

export { SUPPORTED_EXTENSIONS } from './parsers.ts';

/**
 * Creates the JavaScript/TypeScript `CodeNormalizer`. It parses the file with tree-sitter and
 * keeps the text of every code token on the requested lines (identifiers, keywords, operators,
 * literals), separated by single spaces. Comments, whitespace, and line breaks don't affect the
 * result, except a line break that ends a statement through automatic semicolon insertion: every
 * statement end is emitted as `;`. Any change to the code itself changes the result (FR-COST-03).
 */
export async function createJsTsNormalizer(): Promise<CodeNormalizer> {
  const parsers = await createJsTsParsers();

  return {
    normalizeSlice({ path, source, range }: SliceInput): string {
      if (!hasGrammar(path)) {
        throw new KawalError('NORMALIZER_UNSUPPORTED_FILE', `No JS/TS grammar for "${path}".`);
      }
      const text = normalizeLineEndings(source);
      // Same range rules as every normalizer: throws on an invalid range or one past the end.
      sliceLines(text, range);
      const tree = parsers.parse(path, text);
      if (tree === undefined) {
        throw new KawalError('NORMALIZER_PARSE_FAILED', `tree-sitter could not parse "${path}".`);
      }
      try {
        const tokens: string[] = [];
        collectTokens(tree.rootNode, range.startLine - 1, range.endLine - 1, tokens);
        return tokens.join(' ');
      } finally {
        tree.delete();
      }
    },
  };
}

/** `comment` covers // and /* *\/; `html_comment` covers legacy <!-- and --> line comments. */
const COMMENT_TYPES = new Set(['comment', 'html_comment']);

/**
 * Collects, in source order, the part of every token that lies on rows [firstRow, lastRow]
 * (0-based). A token spanning several lines (template literal text, JSX text) contributes only
 * its lines inside the range, so an edit on any of those lines changes the result.
 */
function collectTokens(node: Node, firstRow: number, lastRow: number, out: string[]): void {
  if (node.endPosition.row < firstRow || node.startPosition.row > lastRow) {
    return;
  }
  if (COMMENT_TYPES.has(node.type)) {
    return;
  }
  // Plain string literals are kept whole: their content is code, not formatting. Template
  // literals are traversed instead, so `${...}` expressions are normalized like other code.
  if (node.childCount === 0 || node.type === 'string') {
    const part = linesInRange(node, firstRow, lastRow);
    if (part.length > 0) {
      out.push(part);
    }
    return;
  }
  for (const child of node.children) {
    if (child !== null) {
      collectTokens(child, firstRow, lastRow, out);
    }
  }
  // tree-sitter has no node for a semicolon inserted by ASI, so `return\nx` would read like
  // `return x`. Mark every statement end with `;`, whether written or inserted.
  if (
    SEMICOLON_TERMINATED.has(node.type) &&
    node.endPosition.row <= lastRow &&
    out.at(-1) !== ';' &&
    !hasSeparatorInRange(node, lastRow)
  ) {
    out.push(';');
  }
}

/** Whether the node's written `;` (or `,` between interface members) is a sibling on a range row. */
function hasSeparatorInRange(node: Node, lastRow: number): boolean {
  const next = node.nextSibling;
  return (
    next !== null && (next.type === ';' || next.type === ',') && next.startPosition.row <= lastRow
  );
}

/**
 * Node types the grammars end with a semicolon that ASI may insert. Class fields and interface
 * members get theirs from the enclosing body, hence the sibling check above.
 */
const SEMICOLON_TERMINATED = new Set([
  'expression_statement',
  'variable_declaration',
  'lexical_declaration',
  'using_declaration',
  'return_statement',
  'throw_statement',
  'break_statement',
  'continue_statement',
  'debugger_statement',
  'do_statement',
  'import_statement',
  'export_statement',
  'field_definition',
  'public_field_definition',
  'property_signature',
  'type_alias_declaration',
]);

function linesInRange(node: Node, firstRow: number, lastRow: number): string {
  const startRow = node.startPosition.row;
  if (startRow >= firstRow && node.endPosition.row <= lastRow) {
    return node.text;
  }
  const lines = node.text.split('\n');
  return lines.slice(Math.max(firstRow - startRow, 0), lastRow - startRow + 1).join('\n');
}
