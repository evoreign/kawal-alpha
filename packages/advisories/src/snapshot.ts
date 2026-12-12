import {
  compareStrings,
  hashCanonical,
  KawalError,
  sha256Hex,
  validateAdvisorySnapshotLine,
  validateAdvisorySnapshotManifest,
  validateExploitLine,
} from '@kawal/core';
import type {
  AdvisorySnapshotManifest,
  JsonValue,
  PackageAdvisory,
  SchemaIssue,
  SnapshotEcosystem,
  SnapshotExploits,
  SnapshotLine,
} from '@kawal/core';

import { advisoriesFromOsv } from './advisory.ts';
import { exploitLines } from './exploits.ts';
import type { ExploitSources } from './exploits.ts';
import { readZip } from './zip.ts';

/** One downloaded OSV archive (`https://osv-vulnerabilities.storage.googleapis.com/<eco>/all.zip`). */
export interface SnapshotSource {
  /** Kawal's ecosystem ID, as in symbol IDs and detections, e.g. `pypi`. */
  readonly ecosystem: string;
  /** OSV's spelling, e.g. `PyPI`. */
  readonly osvEcosystem: string;
  readonly archive: Buffer;
  /** When the source published this archive (its Last-Modified time), recorded, never "now". */
  readonly sourceDate: string;
}

/** The exploit data file's name in a snapshot folder. */
const EXPLOITS_FILE = 'exploits.jsonl';

/** A snapshot's manifest.json (schemas/advisory-snapshot.schema.json). */
export type SnapshotManifest = AdvisorySnapshotManifest;

/**
 * Builds an advisory snapshot (ARCHITECTURE §10, FR-SCA-03): one JSON Lines file per ecosystem,
 * one line per package sorted by name, plus a manifest. With `exploits`, it also holds each CVE's
 * KEV and EPSS signals (FR-PRIO-04), so scans read them offline from the same versioned snapshot.
 * Deterministic: the same downloads give the same bytes and the same snapshot ID. It does no I/O;
 * the caller downloads and writes.
 */
export function buildSnapshot(
  sources: readonly SnapshotSource[],
  exploits?: ExploitSources,
): {
  manifest: SnapshotManifest;
  files: Map<string, string>;
} {
  const files = new Map<string, string>();
  const ecosystems: SnapshotEcosystem[] = [];
  const seen = new Set<string>();
  for (const source of sources.toSorted((a, b) => compareStrings(a.ecosystem, b.ecosystem))) {
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(source.ecosystem)) {
      throw invalidSource(`bad ecosystem ID "${source.ecosystem}"`);
    }
    // Each ecosystem names its data file, so a second source would silently replace the first.
    if (seen.has(source.ecosystem)) {
      throw invalidSource(`ecosystem "${source.ecosystem}" is given twice`);
    }
    seen.add(source.ecosystem);

    const byPackage = new Map<string, PackageAdvisory[]>();
    let advisoryCount = 0;
    for (const entry of readZip(source.archive)) {
      if (!entry.name.endsWith('.json')) {
        continue;
      }
      let record: unknown;
      try {
        record = JSON.parse(entry.data.toString('utf8'));
      } catch {
        continue; // A malformed record is skipped, not fatal.
      }
      for (const [name, advisory] of advisoriesFromOsv(record, source.osvEcosystem)) {
        const list = byPackage.get(name) ?? [];
        list.push(advisory);
        byPackage.set(name, list);
        advisoryCount++;
      }
    }
    const lines = [...byPackage]
      .toSorted(([a], [b]) => compareStrings(a, b))
      .map(([name, advisories]): SnapshotLine => ({
        name,
        advisories: advisories.toSorted((a, b) => compareStrings(a.id, b.id)),
      }))
      .map((line) => JSON.stringify(line));
    const file = `${source.ecosystem}.jsonl`;
    const content = lines.length === 0 ? '' : `${lines.join('\n')}\n`;
    files.set(file, content);
    ecosystems.push({
      ecosystem: source.ecosystem,
      osvEcosystem: source.osvEcosystem,
      sourceDate: source.sourceDate,
      archiveSha256: sha256Hex(source.archive),
      file,
      fileSha256: sha256Hex(content),
      packages: byPackage.size,
      advisories: advisoryCount,
    });
  }
  let exploitsEntry: SnapshotExploits | undefined;
  if (exploits !== undefined) {
    const built = exploitLines(exploits);
    const content = built.lines.map((line) => `${JSON.stringify(line)}\n`).join('');
    files.set(EXPLOITS_FILE, content);
    exploitsEntry = {
      kevDate: built.kevDate,
      kevSha256: sha256Hex(exploits.kev),
      epssDate: built.epssDate,
      epssSha256: sha256Hex(exploits.epss),
      file: EXPLOITS_FILE,
      fileSha256: sha256Hex(content),
      kev: built.kev,
      epss: built.epss,
    };
  }
  return {
    manifest: {
      format: 1,
      id: snapshotId(ecosystems, exploitsEntry),
      ecosystems,
      ...(exploitsEntry === undefined ? {} : { exploits: exploitsEntry }),
    },
    files,
  };
}

/** Exploit signals for one CVE (FR-PRIO-04). */
export interface ExploitSignals {
  /** In CISA's Known Exploited Vulnerabilities catalog. */
  readonly kev: boolean;
  /** FIRST's EPSS score (0–1), when it has one. */
  readonly epss?: number;
}

/** Advisories for one package, as read from a snapshot. */
export interface AdvisoryIndex {
  readonly snapshotId: string;
  lookup(ecosystem: string, name: string): readonly PackageAdvisory[];
  /**
   * A CVE's exploit signals, or undefined when the snapshot holds no exploit data (made before
   * Kawal read KEV and EPSS). A CVE missing from the data gets `{ kev: false }`.
   */
  exploits(cve: string): ExploitSignals | undefined;
}

/**
 * Loads a snapshot for matching. A snapshot is read from disk (and mounted into the sandbox), so
 * nothing in it is trusted: the manifest must match its schema (format 1 only), list each
 * ecosystem and file once, and carry the ID its content hashes to; each data file must match the
 * manifest's hash; and every line must match its schema (exploit lines also once per CVE). Anything else is refused with
 * `SNAPSHOT_INVALID` rather than matching less. `normalizeName` lets an adapter apply its
 * ecosystem's name rules (e.g. PEP 503 for PyPI) on both sides.
 */
export function loadSnapshot(
  manifestData: unknown,
  readFile: (file: string) => string,
  normalizeName: (ecosystem: string, name: string) => string = (_ecosystem, name) => name,
  options: {
    /**
     * Check the manifest now but read the data files only on the first `lookup` or `exploits`
     * (NFR-04): a change that touches no manifest or lockfile never looks a package up, and the
     * data is most of a scan's advisory time. The checks are the same; a bad data file fails that
     * first call instead.
     */
    readonly lazy?: boolean;
  } = {},
): AdvisoryIndex {
  const checked = validateAdvisorySnapshotManifest(manifestData);
  if (!checked.ok) {
    throw invalidSnapshot(`its manifest breaks the schema (${describeIssues(checked.error)})`);
  }
  const manifest = checked.value;
  const ecosystemIds = new Set(manifest.ecosystems.map((entry) => entry.ecosystem));
  const fileNames = new Set(manifest.ecosystems.map((entry) => entry.file));
  const count = manifest.ecosystems.length;
  if (manifest.exploits !== undefined) {
    fileNames.add(manifest.exploits.file);
  }
  const files = count + (manifest.exploits === undefined ? 0 : 1);
  if (ecosystemIds.size !== count || fileNames.size !== files) {
    throw invalidSnapshot('its manifest lists an ecosystem or a file twice');
  }
  if (snapshotId(manifest.ecosystems, manifest.exploits) !== manifest.id) {
    throw invalidSnapshot("its manifest doesn't hash to its ID");
  }

  const load = () => loadData(manifest, readFile, normalizeName);
  if (options.lazy !== true) {
    return indexOf(manifest.id, load(), normalizeName);
  }
  let data: ReturnType<typeof load> | undefined;
  const loaded = () => (data ??= load());
  return {
    snapshotId: manifest.id,
    exploits: (cve) => indexOf(manifest.id, loaded(), normalizeName).exploits(cve),
    lookup: (ecosystem, name) =>
      indexOf(manifest.id, loaded(), normalizeName).lookup(ecosystem, name),
  };
}

function loadData(
  manifest: AdvisorySnapshotManifest,
  readFile: (file: string) => string,
  normalizeName: (ecosystem: string, name: string) => string,
): {
  readonly index: Map<string, PackageAdvisory[]>;
  readonly signals: Map<string, ExploitSignals> | undefined;
} {
  const index = new Map<string, PackageAdvisory[]>();
  for (const entry of manifest.ecosystems) {
    const content = readFile(entry.file);
    if (sha256Hex(content) !== entry.fileSha256) {
      throw invalidSnapshot(`${entry.file} doesn't match the manifest`);
    }
    for (const [row, raw] of content.split('\n').entries()) {
      if (raw === '') {
        continue;
      }
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        throw invalidSnapshot(`${entry.file} line ${String(row + 1)} is not JSON`);
      }
      const line = validateAdvisorySnapshotLine(data);
      if (!line.ok) {
        throw invalidSnapshot(
          `${entry.file} line ${String(row + 1)} breaks the schema (${describeIssues(line.error)})`,
        );
      }
      const key = `${entry.ecosystem}\u0000${normalizeName(entry.ecosystem, line.value.name)}`;
      index.set(key, [...(index.get(key) ?? []), ...line.value.advisories]);
    }
  }
  const signals =
    manifest.exploits === undefined ? undefined : loadExploits(manifest.exploits, readFile);
  return { index, signals };
}

function indexOf(
  snapshotId: string,
  { index, signals }: ReturnType<typeof loadData>,
  normalizeName: (ecosystem: string, name: string) => string,
): AdvisoryIndex {
  return {
    snapshotId,
    exploits: (cve) => (signals === undefined ? undefined : (signals.get(cve) ?? { kev: false })),
    lookup: (ecosystem, name) =>
      index.get(`${ecosystem}\u0000${normalizeName(ecosystem, name)}`) ?? [],
  };
}

function loadExploits(
  entry: SnapshotExploits,
  readFile: (file: string) => string,
): Map<string, ExploitSignals> {
  const content = readFile(entry.file);
  if (sha256Hex(content) !== entry.fileSha256) {
    throw invalidSnapshot(`${entry.file} doesn't match the manifest`);
  }
  const signals = new Map<string, ExploitSignals>();
  for (const [row, raw] of content.split('\n').entries()) {
    if (raw === '') {
      continue;
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw invalidSnapshot(`${entry.file} line ${String(row + 1)} is not JSON`);
    }
    const line = validateExploitLine(data);
    if (!line.ok) {
      throw invalidSnapshot(
        `${entry.file} line ${String(row + 1)} breaks the schema (${describeIssues(line.error)})`,
      );
    }
    if (signals.has(line.value.cve)) {
      throw invalidSnapshot(`${entry.file} lists ${line.value.cve} twice`);
    }
    signals.set(line.value.cve, {
      kev: line.value.kev === true,
      ...(line.value.epss === undefined ? {} : { epss: line.value.epss }),
    });
  }
  return signals;
}

/** The snapshot ID: a content hash of the manifest's other fields, which include each file's hash. */
function snapshotId(
  ecosystems: readonly SnapshotEcosystem[],
  exploits: SnapshotExploits | undefined,
): string {
  return hashCanonical({
    format: 1,
    ecosystems,
    ...(exploits === undefined ? {} : { exploits }),
  } as unknown as JsonValue);
}

function invalidSource(reason: string): KawalError {
  return new KawalError('SNAPSHOT_INVALID', `Cannot build the advisory snapshot: ${reason}.`);
}

function invalidSnapshot(reason: string): KawalError {
  return new KawalError(
    'SNAPSHOT_INVALID',
    `The advisory snapshot is invalid: ${reason}. Run \`kawal advisories update\`.`,
  );
}

function describeIssues(issues: readonly SchemaIssue[]): string {
  return issues
    .slice(0, 3)
    .map((issue) => `${issue.path || '/'} ${issue.message}`)
    .join('; ');
}
