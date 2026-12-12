import { createSourceParser } from './tree-sitter.ts';
import type { SourceParser } from './tree-sitter.ts';

/** Parses Python files with tree-sitter. */
export type PythonParser = SourceParser;

/** Loads the Python grammar. */
export const createPythonParser = (): Promise<PythonParser> => createSourceParser('python');
