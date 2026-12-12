import { compareNumbers, compareStrings } from '@kawal/core';

const PATTERN = new RegExp(
  '^\\s*v?' +
    '(?:(?<epoch>\\d+)!)?' +
    '(?<release>\\d+(?:\\.\\d+)*)' +
    '(?:[-_.]?(?<prePhase>a|alpha|b|beta|c|rc|pre|preview)[-_.]?(?<preNumber>\\d*))?' +
    '(?:-(?<postImplicit>\\d+)|[-_.]?(?:post|rev|r)[-_.]?(?<postNumber>\\d*))?' +
    '(?:[-_.]?dev[-_.]?(?<devNumber>\\d*))?' +
    '(?:\\+(?<local>[a-z0-9]+(?:[-_.][a-z0-9]+)*))?' +
    '\\s*$',
  'i',
);
const PHASE: Readonly<Record<string, number>> = {
  a: 0,
  alpha: 0,
  b: 1,
  beta: 1,
  c: 2,
  rc: 2,
  pre: 2,
  preview: 2,
};

/** -Infinity / +Infinity stand for "sorts before / after everything" in PEP 440's comparison key. */
interface Key {
  readonly epoch: number;
  readonly release: readonly number[];
  readonly pre: readonly [number, number];
  readonly post: number;
  readonly dev: number;
  readonly local: readonly (number | string)[] | undefined;
}

/**
 * Orders two PyPI versions by PEP 440 (https://peps.python.org/pep-0440/#summary-of-permitted-suffixes-and-relative-ordering):
 * epoch, then release (trailing zeros don't count), then dev < pre-release < final < post-release,
 * then local labels. Normalizes spelling variants (alpha → a, -1 → .post1, …). Returns undefined
 * for a string that isn't a PEP 440 version, so the caller skips the range rather than guessing.
 */
export function comparePep440(a: string, b: string): number | undefined {
  const left = key(a);
  const right = key(b);
  if (left === undefined || right === undefined) {
    return undefined;
  }
  return (
    compareNumbers(left.epoch, right.epoch) ||
    compareRelease(left.release, right.release) ||
    compareNumbers(left.pre[0], right.pre[0]) ||
    compareNumbers(left.pre[1], right.pre[1]) ||
    compareNumbers(left.post, right.post) ||
    compareNumbers(left.dev, right.dev) ||
    compareLocal(left.local, right.local)
  );
}

function key(version: string): Key | undefined {
  const groups = PATTERN.exec(version)?.groups;
  if (groups === undefined) {
    return undefined;
  }
  const release = (groups.release ?? '').split('.').map(Number);
  // Trailing zeros are insignificant: 1.0 == 1.0.0.
  while (release.length > 1 && release.at(-1) === 0) {
    release.pop();
  }
  const hasPre = groups.prePhase !== undefined;
  const hasPost = groups.postImplicit !== undefined || groups.postNumber !== undefined;
  const hasDev = groups.devNumber !== undefined;
  const pre: readonly [number, number] = hasPre
    ? [PHASE[(groups.prePhase ?? '').toLowerCase()] ?? 0, numberOrZero(groups.preNumber)]
    : // A dev release of a final version sorts before its pre-releases; otherwise no pre-release
      // sorts after all pre-releases.
      !hasPost && hasDev
      ? [-Infinity, 0]
      : [Infinity, 0];
  return {
    epoch: Number(groups.epoch ?? '0'),
    release,
    pre,
    post: hasPost ? numberOrZero(groups.postImplicit ?? groups.postNumber) : -Infinity,
    dev: hasDev ? numberOrZero(groups.devNumber) : Infinity,
    local:
      groups.local === undefined
        ? undefined
        : groups.local
            .toLowerCase()
            .split(/[-_.]/)
            .map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
  };
}

/** A suffix number; an implicit one (`1.0a`, `1.0.post`) is 0, so an empty match counts as 0. */
function numberOrZero(digits: string | undefined): number {
  return digits === undefined || digits === '' ? 0 : Number(digits);
}

function compareRelease(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const order = compareNumbers(a[i] ?? 0, b[i] ?? 0);
    if (order !== 0) {
      return order;
    }
  }
  return 0;
}

/** No local label sorts first; numeric segments sort after alphanumeric ones; longer wins ties. */
function compareLocal(
  a: readonly (number | string)[] | undefined,
  b: readonly (number | string)[] | undefined,
): number {
  if (a === undefined || b === undefined) {
    return a === b ? 0 : a === undefined ? -1 : 1;
  }
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (typeof x === 'number' && typeof y === 'number') {
      const order = compareNumbers(x, y);
      if (order !== 0) {
        return order;
      }
    } else if (typeof x === 'number' || typeof y === 'number') {
      return typeof x === 'number' ? 1 : -1;
    } else {
      const order = compareStrings(String(x), String(y));
      if (order !== 0) {
        return order;
      }
    }
  }
  return compareNumbers(a.length, b.length);
}

/** PEP 503 name normalization: case-insensitive, and runs of `-`, `_`, `.` are equivalent. */
export function normalizePypiName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}
