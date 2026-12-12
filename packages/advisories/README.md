# @kawal/advisories

Advisory snapshots: builds a local, versioned snapshot from OSV data, CISA's KEV catalog, and
FIRST's EPSS scores, and matches package versions against it.

|           |                                                                          |
| --------- | ------------------------------------------------------------------------ |
| Location  | `packages/advisories`                                                    |
| Kind      | package                                                                  |
| Status    | In progress (M1): OSV, EPSS, and KEV snapshots and version matching done |
| Milestone | M1; signed bundles in M6b                                                |

## Requirements covered

| ID         | Status  | Tests                                                                  |
| ---------- | ------- | ---------------------------------------------------------------------- |
| FR-SCA-02  | Partial | `src/match.test.ts` (OSV range evaluation, SemVer order)               |
| FR-SCA-03  | Partial | `src/snapshot.test.ts`, `src/zip.test.ts` (local, versioned snapshots) |
| FR-PRIO-04 | Done    | `src/snapshot.test.ts` (KEV and EPSS in the snapshot)                  |

## Public API

- `buildSnapshot(sources, exploits?)`, `SnapshotSource`, `ExploitSources`, `SnapshotManifest`:
  turns OSV's per-ecosystem `all.zip` archives into one JSON Lines file per ecosystem (one line per
  package, sorted) plus a manifest. With `exploits` (the KEV catalog JSON and the gzipped EPSS CSV
  as downloaded), it adds `exploits.jsonl`, one line per CVE sorted, with each source's own date and
  hash in the manifest. A file whose overall shape is wrong is refused; a single malformed entry is
  skipped. Deterministic: the same archives give the same bytes and the same snapshot ID (a
  content hash). No I/O: the caller downloads and writes.
- `loadSnapshot(manifest, readFile, normalizeName?)`, `AdvisoryIndex`: loads a snapshot for lookups.
  The snapshot comes from disk (and is mounted into the sandbox), so nothing in it is trusted: the
  manifest (`unknown`) must match `schemas/advisory-snapshot.schema.json` (format 1 only), list each
  ecosystem and file once, and hash to its own ID; each data file must match its hash; and every
  line must match the schema. File names are checked before any file is read.
  `index.exploits(cve)` gives `ExploitSignals` (`kev`, `epss`); a CVE missing from the data gets
  `{ kev: false }`, and a snapshot made before exploit data existed gives `undefined`, so nothing
  claims `kev: false` without data.
- `isAffected(advisory, version, ecosystemOrder?)`, `VersionOrder`: OSV's evaluation rules
  (listed versions; ranges sorted, several intervals, inclusive `last_affected`). `SEMVER` ranges use
  `compareSemver`; `ECOSYSTEM` ranges need the order the language adapter provides (e.g. PEP 440),
  and a range that can't be ordered is skipped, not guessed.
- `compareSemver(a, b)`: Semantic Versioning 2.0.0 order (optional leading `v`).
- `advisoriesFromOsv(record, osvEcosystem)`: the fields Kawal keeps from an OSV record. Withdrawn
  records, GIT ranges, malformed parts, and empty strings are dropped, so the output always passes
  the snapshot schema.
- `PackageAdvisory`, `AdvisoryRange`, `RangeEvent`, `SnapshotLine`: generated from
  `schemas/advisory-snapshot.schema.json` (re-exported from `@kawal/core`).
- `readZip(archive, limits?)`, `ZipEntry`, `ZipLimits`: a generator over the entries of a ZIP or
  ZIP64 archive held in memory, with bounds checks and an entry-size limit. Entries are yielded
  one at a time, so the uncompressed archive is never held whole. Written here instead of adding
  a dependency.

No ecosystem is named in this package's logic (ARCHITECTURE §3 rule 1): callers pass Kawal's and
OSV's ecosystem names, and adapters pass their version order and name rules.

## Measured on real data (2026-10-17)

Building npm, PyPI, and Go together: 12 s, 270,000 advisories for 240,000 packages, about 100 MB of
JSON Lines. Loading it with schema validation of every line: 2.5 s; every real line passes.
Reading the npm archive peaks at 0.30 GB of memory, against 1.44 GB when all entries are held at
once. Every CVE seeded in the fixtures is found (lodash CVE-2021-23337, axios CVE-2021-3749,
PyYAML CVE-2020-1747, golang.org/x/text CVE-2021-38561).

KEV and EPSS (2026-10-18): 1,748 KEV entries and 390,724 EPSS scores become a 15 MB
`exploits.jsonl` in 1.1 s; loading it with schema validation adds 0.6 s to a scan.

## Error codes

| Code               | Meaning                                                                                                                                                                                                                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ZIP_INVALID`      | The archive is malformed, truncated, or has an oversized entry                                                                                                                                                                                                                                                                                                      |
| `SNAPSHOT_INVALID` | Building: bad or repeated ecosystem ID, a KEV catalog that isn't JSON with a vulnerabilities list, or an EPSS file that isn't gzip with its CSV header. Loading: a CVE listed twice in the exploit file, the manifest or a line breaks the schema, an ecosystem or file is listed twice, the manifest doesn't hash to its ID, or a data file doesn't match its hash |

## Data licenses

OSV aggregates advisories under their sources' licenses, mostly CC-BY 4.0 (GitHub Advisory
Database, PyPI, Go vulnerability database), which requires attribution. Every finding keeps the
advisory ID, and reports credit OSV and the source database. CISA's KEV catalog is US government
work, free to use. FIRST's EPSS scores are free to use with attribution to FIRST.

## Dependencies

- `@kawal/core`: hashing, comparators, errors.
- `node:zlib`: inflating ZIP entries and the gzipped EPSS file.
