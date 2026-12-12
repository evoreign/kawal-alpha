/**
 * Orders strings by UTF-16 code unit. Unlike `localeCompare`, the result never depends on the
 * machine's locale (docs/conventions/determinism.md).
 */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders numbers ascending. Rejects NaN, which has no stable position. Uses comparisons, not
 * subtraction, because `Infinity - Infinity` is NaN.
 */
export function compareNumbers(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) {
    throw new RangeError('compareNumbers cannot order NaN');
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Builds a comparator that orders items by the string key `select` returns, by code unit.
 * Example: `findings.toSorted(byStringKey((f) => f.fingerprint))`.
 */
export function byStringKey<T>(select: (item: T) => string): (a: T, b: T) => number {
  return (a, b) => compareStrings(select(a), select(b));
}
