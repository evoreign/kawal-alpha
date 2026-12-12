import { createSourceParser } from './tree-sitter.ts';
import type { SourceParser } from './tree-sitter.ts';

/** Parses Go files with tree-sitter. */
export type GoParser = SourceParser;

/** Loads the Go grammar. */
export const createGoParser = (): Promise<GoParser> => createSourceParser('go');
