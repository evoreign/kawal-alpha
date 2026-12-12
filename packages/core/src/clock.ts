/**
 * Source of the current time. Analysis code receives a Clock instead of reading the wall clock,
 * so its output is reproducible (NFR-01). Apps create the real implementation.
 */
export interface Clock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
}

/** A clock that always returns the same instant. For tests and replays. */
export function fixedClock(epochMilliseconds: number): Clock {
  if (!Number.isSafeInteger(epochMilliseconds)) {
    throw new RangeError(`fixedClock needs a safe integer, got ${String(epochMilliseconds)}`);
  }
  return { now: () => epochMilliseconds };
}
