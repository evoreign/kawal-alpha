import type { AdvisoryRange, PackageAdvisory, RangeEvent } from '@kawal/core';
import { compareSemver } from './semver.ts';

/** Orders two versions of one ecosystem; undefined when either can't be parsed. */
export type VersionOrder = (a: string, b: string) => number | undefined;

/**
 * Whether `version` is affected by `advisory`, following the OSV evaluation rules
 * (https://ossf.github.io/osv-schema/#evaluation): listed in `versions`, or inside a range.
 * `SEMVER` ranges use SemVer order; `ECOSYSTEM` ranges use `ecosystemOrder`, which the language
 * adapter provides (e.g. PEP 440 for PyPI). A range whose versions can't be ordered is skipped.
 */
export function isAffected(
  advisory: PackageAdvisory,
  version: string,
  ecosystemOrder: VersionOrder | undefined,
): boolean {
  // A listed version is the same version under the ecosystem's rules, not only the same string:
  // git tags keep a `v` (`v0.10.0`), and PEP 440 spells `2015.9.6` as `2015.09.06` and `3.1.0rc1`
  // as `3.1.0.rc1`. OSV's own API matches all of these.
  const same = (listed: string): boolean =>
    listed === version ||
    listed === `v${version}` ||
    (ecosystemOrder ?? compareSemver)(listed.replace(/^v/, ''), version) === 0;
  if (advisory.versions.some(same)) {
    return true;
  }
  return advisory.ranges.some((range) => {
    const order = range.type === 'SEMVER' ? compareSemver : ecosystemOrder;
    return order !== undefined && inRange(range, version, order) === true;
  });
}

/**
 * OSV's algorithm: sort the events by version, then walk them up to `version`. `introduced`
 * starts an affected interval, `fixed` (at or below the version) and `last_affected` (below it)
 * end one. Several intervals per range are allowed. "0" means "since the first version".
 * Returns undefined when some version can't be ordered.
 */
function inRange(range: AdvisoryRange, version: string, order: VersionOrder): boolean | undefined {
  const bound = (event: RangeEvent): string =>
    'introduced' in event ? event.introduced : 'fixed' in event ? event.fixed : event.last_affected;
  const compare = (a: string, b: string): number | undefined =>
    a === b ? 0 : a === '0' ? -1 : b === '0' ? 1 : order(a, b);

  const events = [...range.events];
  for (const event of events) {
    if (bound(event) !== '0' && order(bound(event), bound(event)) === undefined) {
      return undefined;
    }
  }
  if (order(version, version) === undefined) {
    return undefined;
  }
  events.sort((a, b) => compare(bound(a), bound(b)) ?? 0);

  let affected = false;
  for (const event of events) {
    const cmp = compare(version, bound(event)) ?? 0;
    if ('introduced' in event) {
      if (cmp >= 0) {
        affected = true;
      }
    } else if ('fixed' in event) {
      if (cmp >= 0) {
        affected = false;
      }
    } else if (cmp > 0) {
      affected = false;
    }
  }
  return affected;
}
