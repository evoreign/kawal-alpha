import { createRequire } from 'node:module';

import treeSitter from '@vscode/tree-sitter-wasm';
import type { Parser, Tree } from '@vscode/tree-sitter-wasm';

/** Parses the files of one language with tree-sitter. */
export interface SourceParser {
  /** The tree for `source`, or undefined when tree-sitter returns none. The caller deletes it. */
  parse(source: string): Tree | undefined;
}

const require = createRequire(import.meta.url);
let initialized: Promise<string> | undefined;

/** Starts the tree-sitter runtime once, and returns the folder of the grammars. */
function init(): Promise<string> {
  initialized ??= (async () => {
    const wasmDir = require
      .resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter.wasm')
      .replace(/tree-sitter\.wasm$/, '');
    await treeSitter.Parser.init({ locateFile: (file) => wasmDir + file });
    return wasmDir;
  })();
  return initialized;
}

/** Loads one grammar (one WebAssembly module), e.g. `python` or `go`. */
export async function createSourceParser(grammar: 'python' | 'go'): Promise<SourceParser> {
  const wasmDir = await init();
  const language = await treeSitter.Language.load(`${wasmDir}tree-sitter-${grammar}.wasm`);
  const parser: Parser = new treeSitter.Parser();
  parser.setLanguage(language);
  return { parse: (source) => parser.parse(source) ?? undefined };
}
