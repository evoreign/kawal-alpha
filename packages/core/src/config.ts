import { parseDocument } from 'yaml';

import { hashCanonical } from './hash.ts';
import type { JsonValue } from './canonical-json.ts';
import type { KawalConfig } from './generated/config.ts';
import { err } from './result.ts';
import type { Result } from './result.ts';
import { validateConfig } from './schema-validation.ts';
import type { SchemaIssue } from './schema-validation.ts';

/** The config used when the repository has no `.kawal.yml`. */
export const DEFAULT_CONFIG: KawalConfig = { version: 1 };

/**
 * Parses and validates `.kawal.yml` text (FR-CFG-01). The file comes from the repository, so it is
 * untrusted: YAML is read with the core schema only (no custom tags or type coercion beyond JSON),
 * aliases are refused (no "billion laughs" expansion), duplicate keys are errors, and any YAML
 * warning fails the load. Problems are returned with their location, never thrown.
 */
export function parseConfig(text: string): Result<KawalConfig, readonly SchemaIssue[]> {
  const document = parseDocument(text, {
    schema: 'core',
    merge: false,
    uniqueKeys: true,
    prettyErrors: false,
  });
  const problems = [...document.errors, ...document.warnings];
  if (problems.length > 0) {
    return err(
      problems.map((problem) => ({
        path: '',
        message: `YAML ${problem.code} at line ${String(problem.linePos?.[0].line ?? 0)}: ${firstLine(problem.message)}`,
      })),
    );
  }
  let data: unknown;
  try {
    // maxAliasCount 0 makes any alias an error, which rules out "billion laughs" expansion.
    data = document.toJS({ maxAliasCount: 0 });
  } catch (error) {
    return err([{ path: '', message: `YAML could not be read: ${String(error)}` }]);
  }
  return validateConfig(data ?? {});
}

/** SHA-256 of the config's canonical JSON, recorded in every scan result (ARCHITECTURE §4.3). */
export function hashConfig(config: KawalConfig): string {
  return hashCanonical(config as unknown as JsonValue);
}

function firstLine(message: string): string {
  return message.split('\n', 1)[0] ?? message;
}
