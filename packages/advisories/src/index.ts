// Public API of @kawal/advisories. Export only what other packages need; everything else stays internal.
export { advisoriesFromOsv } from './advisory.ts';
// The snapshot types are generated from schemas/advisory-snapshot.schema.json.
export type { AdvisoryRange, PackageAdvisory, RangeEvent, SnapshotLine } from '@kawal/core';
export { isAffected } from './match.ts';
export type { VersionOrder } from './match.ts';
export { compareSemver } from './semver.ts';
export { buildSnapshot, loadSnapshot } from './snapshot.ts';
export type {
  AdvisoryIndex,
  ExploitSignals,
  SnapshotManifest,
  SnapshotSource,
} from './snapshot.ts';
export type { ExploitSources } from './exploits.ts';
export { readZip } from './zip.ts';
export type { ZipEntry, ZipLimits } from './zip.ts';
