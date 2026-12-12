import { compareStrings } from '@kawal/core';
import type { AdvisoryRange, AdvisorySeverity, PackageAdvisory, RangeEvent } from '@kawal/core';

// The snapshot types come from schemas/advisory-snapshot.schema.json. Everything built here must
// pass that schema, because loadSnapshot validates every line: empty strings are dropped below.
const SUMMARY_LIMIT = 300;
const LEVELS = new Set(['low', 'moderate', 'high', 'critical']);

/**
 * Extracts, from one OSV record (untrusted JSON), the advisories for packages of `osvEcosystem`,
 * keyed by package name. Withdrawn records and malformed parts are dropped, never guessed at.
 * GIT ranges are dropped: Kawal matches released versions.
 */
export function advisoriesFromOsv(
  record: unknown,
  osvEcosystem: string,
): Map<string, PackageAdvisory> {
  const out = new Map<string, PackageAdvisory>();
  if (!isObject(record) || typeof record.id !== 'string' || record.withdrawn !== undefined) {
    return out;
  }
  const base = {
    id: record.id,
    aliases: strings(record.aliases).toSorted(compareStrings),
    summary: text(record.summary ?? record.details).slice(0, SUMMARY_LIMIT),
    published: text(record.published),
    modified: text(record.modified),
    cwes: cwes(record.database_specific),
    severity: severity(record.severity, record.database_specific),
  };
  for (const affected of Array.isArray(record.affected) ? record.affected : []) {
    if (!isObject(affected) || !isObject(affected.package)) {
      continue;
    }
    const { ecosystem, name } = affected.package;
    if (ecosystem !== osvEcosystem || typeof name !== 'string' || name === '') {
      continue;
    }
    const previous = out.get(name);
    const ranges = [...(previous?.ranges ?? []), ...parseRanges(affected.ranges)];
    const versions = [...(previous?.versions ?? []), ...strings(affected.versions)];
    const symbols = mergeSymbols(previous?.symbols, affected.ecosystem_specific);
    out.set(name, {
      ...base,
      ranges,
      versions: [...new Set(versions)].toSorted(compareStrings),
      ...(symbols.length === 0 ? {} : { symbols }),
    });
  }
  return out;
}

/**
 * The functions an affected package lists (Go's vulnerability database: `ecosystem_specific.imports`,
 * a package path and its vulnerable symbols), added to the ones already read for this package.
 * An import with no symbols says only that the package is affected, which says nothing about
 * functions, so it is dropped.
 */
function mergeSymbols(
  previous: PackageAdvisory['symbols'],
  ecosystemSpecific: unknown,
): NonNullable<PackageAdvisory['symbols']> {
  const names = new Map<string, Set<string>>();
  for (const entry of previous ?? []) {
    names.set(entry.path, new Set(entry.names));
  }
  const imports = isObject(ecosystemSpecific) ? ecosystemSpecific.imports : undefined;
  for (const item of Array.isArray(imports) ? imports : []) {
    if (!isObject(item) || !isText(item.path)) {
      continue;
    }
    const listed = strings(item.symbols);
    if (listed.length > 0) {
      names.set(item.path, new Set([...(names.get(item.path) ?? []), ...listed]));
    }
  }
  return [...names]
    .toSorted((a, b) => compareStrings(a[0], b[0]))
    .map(([path, set]) => ({ path, names: toNonEmpty([...set].toSorted(compareStrings)) }));
}

function toNonEmpty(list: string[]): [string, ...string[]] {
  const [first, ...rest] = list;
  return [first ?? '', ...rest];
}

function parseRanges(value: unknown): AdvisoryRange[] {
  const ranges: AdvisoryRange[] = [];
  for (const range of Array.isArray(value) ? value : []) {
    if (!isObject(range) || (range.type !== 'SEMVER' && range.type !== 'ECOSYSTEM')) {
      continue;
    }
    const events: RangeEvent[] = [];
    for (const event of Array.isArray(range.events) ? range.events : []) {
      if (!isObject(event)) {
        continue;
      }
      if (isText(event.introduced)) {
        events.push({ introduced: event.introduced });
      } else if (isText(event.fixed)) {
        events.push({ fixed: event.fixed });
      } else if (isText(event.last_affected)) {
        events.push({ last_affected: event.last_affected });
      }
    }
    // The schema requires at least one event per range.
    const [first, ...rest] = events;
    if (first !== undefined) {
      ranges.push({ type: range.type, events: [first, ...rest] });
    }
  }
  return ranges;
}

function severity(list: unknown, databaseSpecific: unknown): AdvisorySeverity {
  const result: AdvisorySeverity = {};
  const entries = Array.isArray(list) ? list.filter(isObject) : [];
  const pick = (type: string, prefix: RegExp) =>
    entries.find((e) => e.type === type && typeof e.score === 'string' && prefix.test(e.score))
      ?.score as string | undefined;
  const v3 = pick('CVSS_V3', /^CVSS:3\.[01]\//);
  const v4 = pick('CVSS_V4', /^CVSS:4\.0\//);
  if (v3 !== undefined) {
    // 3.0 and 3.1 vectors score the same way; Kawal records them as 3.1.
    result.cvss = { version: '3.1', vector: v3.replace(/^CVSS:3\.0\//, 'CVSS:3.1/') };
  } else if (v4 !== undefined) {
    result.cvss = { version: '4.0', vector: v4 };
  }
  const level = isObject(databaseSpecific) ? databaseSpecific.severity : undefined;
  if (typeof level === 'string' && LEVELS.has(level.toLowerCase())) {
    result.level = level.toLowerCase() as NonNullable<AdvisorySeverity['level']>;
  }
  return result;
}

function cwes(databaseSpecific: unknown): string[] {
  const ids = isObject(databaseSpecific) ? strings(databaseSpecific.cwe_ids) : [];
  return [...new Set(ids.filter((id) => /^CWE-\d+$/.test(id)))].toSorted(compareStrings);
}

/** The non-empty strings of an array (the snapshot schema allows no empty IDs or versions). */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isText) : [];
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
