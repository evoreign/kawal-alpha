import { parse } from 'yaml';

import { KawalError } from '@kawal/core';

/** Which functions of a package an advisory is about (FR-REACH-02). */
export interface VulnSymbolEntry {
  /** Any ID of the advisory (CVE or GHSA); the finding's advisories are matched against these. */
  readonly advisories: readonly string[];
  /** The package as the ecosystem names it, e.g. `lodash` or `PyYAML`. */
  readonly package: string;
  /** The names the code imports it by: `lodash`; `yaml` for PyYAML. Defaults to the package name. */
  readonly modules: readonly string[];
  /** The vulnerable functions of the package, as exported. `*` means any use of the package. */
  readonly symbols: readonly string[];
}

const ADVISORY_ID =
  /^(?:CVE-\d{4}-\d{4,}|GHSA(?:-[a-z0-9]{4}){3}|PYSEC-\d{4}-\d+|[A-Z]{2,10}-[A-Za-z0-9-]+)$/;
const NAME = /^[A-Za-z0-9@][A-Za-z0-9@._/-]{0,213}$/;
const SYMBOL = /^(?:\*|[A-Za-z_$][A-Za-z0-9_$]{0,127})$/;

/**
 * Reads a vulnerable-symbols file (`rules/<language>/vuln-symbols.yaml`): an `entries` list. Throws
 * `VULN_SYMBOLS_INVALID`, naming the entry, for anything malformed, so a typo can't silently turn
 * an entry off.
 */
export function parseVulnSymbols(text: string, source: string): VulnSymbolEntry[] {
  let data: unknown;
  try {
    data = parse(text);
  } catch (error) {
    throw new KawalError('VULN_SYMBOLS_INVALID', `${source} is not valid YAML.`, { cause: error });
  }
  const entries = (data as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) {
    throw new KawalError('VULN_SYMBOLS_INVALID', `${source} needs an "entries" list.`);
  }
  return entries.map((raw: unknown, index) => {
    const where = `${source} entry ${String(index + 1)}`;
    const entry = raw as Record<string, unknown> | null;
    const strings = (key: string, pattern: RegExp, required: boolean): string[] => {
      const value = entry?.[key];
      if (value === undefined && !required) {
        return [];
      }
      if (
        !Array.isArray(value) ||
        value.length === 0 ||
        !value.every((item) => typeof item === 'string' && pattern.test(item))
      ) {
        throw new KawalError(
          'VULN_SYMBOLS_INVALID',
          `${where}: "${key}" must be a list of valid names.`,
        );
      }
      return value as string[];
    };
    const pkg = entry?.package;
    if (typeof pkg !== 'string' || !NAME.test(pkg)) {
      throw new KawalError('VULN_SYMBOLS_INVALID', `${where}: "package" must be a package name.`);
    }
    const extra = Object.keys(entry ?? {}).filter(
      (key) => !['advisories', 'package', 'modules', 'symbols', 'note'].includes(key),
    );
    if (extra.length > 0) {
      throw new KawalError('VULN_SYMBOLS_INVALID', `${where}: unknown field "${extra[0] ?? ''}".`);
    }
    const modules = strings('modules', NAME, false);
    return {
      advisories: strings('advisories', ADVISORY_ID, true),
      package: pkg,
      modules: modules.length === 0 ? [pkg] : modules,
      symbols: strings('symbols', SYMBOL, true),
    };
  });
}
