import { createRequire } from 'node:module';

import treeSitter from '@vscode/tree-sitter-wasm';
import type { Language, Parser, Tree } from '@vscode/tree-sitter-wasm';

const GRAMMARS = {
  javascript: 'tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
} as const;
type Grammar = keyof typeof GRAMMARS;

const EXTENSION_GRAMMAR: Readonly<Record<string, Grammar>> = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
};

/** File extensions the JS/TS grammars understand. */
export const SUPPORTED_EXTENSIONS: readonly string[] = Object.keys(EXTENSION_GRAMMAR).sort();

/** Parses JS/TS files with tree-sitter. */
export interface JsTsParsers {
  /**
   * Parses `source` with the grammar for `path`'s extension; undefined when there is none or
   * tree-sitter returns no tree. The caller deletes the tree.
   */
  parse(path: string, source: string): Tree | undefined;
}

/** Loads the three grammars (one WebAssembly module each) and returns a parser per extension. */
export async function createJsTsParsers(): Promise<JsTsParsers> {
  const require = createRequire(import.meta.url);
  const wasmDir = require
    .resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter.wasm')
    .replace(/tree-sitter\.wasm$/, '');
  await treeSitter.Parser.init({ locateFile: (file) => wasmDir + file });

  const parsers = new Map<Grammar, Parser>();
  for (const grammar of Object.keys(GRAMMARS) as Grammar[]) {
    const language: Language = await treeSitter.Language.load(wasmDir + GRAMMARS[grammar]);
    const parser = new treeSitter.Parser();
    parser.setLanguage(language);
    parsers.set(grammar, parser);
  }
  return {
    parse(path, source) {
      const grammar = EXTENSION_GRAMMAR[extensionOf(path)];
      const parser = grammar === undefined ? undefined : parsers.get(grammar);
      return parser?.parse(source) ?? undefined;
    },
  };
}

/** Whether a grammar exists for the file's extension. */
export function hasGrammar(path: string): boolean {
  return EXTENSION_GRAMMAR[extensionOf(path)] !== undefined;
}

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}
