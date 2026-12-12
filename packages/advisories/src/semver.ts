import { compareNumbers, compareStrings } from '@kawal/core';

interface SemVer {
  readonly core: readonly [number, number, number];
  readonly prerelease: readonly string[];
}

const PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Orders two Semantic Versioning 2.0.0 versions (OSV range type `SEMVER`, used by npm, Go, and
 * others). Accepts an optional leading `v`; build metadata is ignored, as the spec says. Returns
 * undefined if either side isn't valid SemVer, so the caller can skip the range rather than guess.
 */
export function compareSemver(a: string, b: string): number | undefined {
  const left = parse(a);
  const right = parse(b);
  if (left === undefined || right === undefined) {
    return undefined;
  }
  for (let i = 0; i < 3; i++) {
    const order = compareNumbers(left.core[i] ?? 0, right.core[i] ?? 0);
    if (order !== 0) {
      return order;
    }
  }
  // A version without a prerelease is higher than the same version with one.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return left.prerelease.length === right.prerelease.length
      ? 0
      : left.prerelease.length === 0
        ? 1
        : -1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === undefined) {
      return -1;
    }
    if (y === undefined) {
      return 1;
    }
    const order = compareIdentifier(x, y);
    if (order !== 0) {
      return order;
    }
  }
  return 0;
}

function compareIdentifier(x: string, y: string): number {
  const xNumeric = /^\d+$/.test(x);
  const yNumeric = /^\d+$/.test(y);
  if (xNumeric && yNumeric) {
    return compareNumbers(Number(x), Number(y));
  }
  if (xNumeric !== yNumeric) {
    return xNumeric ? -1 : 1; // Numeric identifiers sort before alphanumeric ones.
  }
  return compareStrings(x, y);
}

function parse(version: string): SemVer | undefined {
  const match = PATTERN.exec(version);
  if (match === null) {
    return undefined;
  }
  const core = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  if (!core.every(Number.isSafeInteger)) {
    return undefined;
  }
  return { core, prerelease: match[4] === undefined ? [] : match[4].split('.') };
}
