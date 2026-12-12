import { compareSemver } from '@kawal/advisories';

/**
 * `19.03.9` is not valid SemVer (leading zero), but Docker, and so Go advisories for it, use such
 * versions, and OSV orders them by their numbers. Drop the leading zeros of the three numbers
 * before the SemVer comparison; anything else that is not SemVer still gives undefined.
 */
function normalize(version: string): string {
  return version.replace(
    /^v?(\d+)\.(\d+)\.(\d+)/,
    (_, major: string, minor: string, patch: string) =>
      `${String(Number(major))}.${String(Number(minor))}.${String(Number(patch))}`,
  );
}

/** The order of Go module versions (OSV `ECOSYSTEM` ranges for Go are SemVer ranges). */
export function compareGoVersions(a: string, b: string): number | undefined {
  return compareSemver(normalize(a), normalize(b));
}
