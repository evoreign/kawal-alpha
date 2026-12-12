/**
 * Where a scan's time goes (NFR-09): named step durations in milliseconds, printed on stderr as one
 * `kawal: timings {...}` line when the scan is run with `--timings`. They never enter the scan
 * result, so the result stays byte-identical between runs (NFR-01).
 */
export interface StepTimings {
  /**
   * Runs `step` and adds its duration under `name`. A step timed inside another is counted only
   * under its own name: the outer step gets the time when none of its inner steps was running.
   * Steps of different `scoped` timings may run at the same time (the merge base's run beside the
   * change's): each scoped timings keeps its own stack of running steps, so they never take each
   * other's time. Within one, an outer step's inner steps may overlap; it gets the time none of
   * them ran. Every duration is zero or more.
   */
  time<T>(name: string, step: () => Promise<T>): Promise<T>;
  /** The same timings with `prefix` before every name (`base.` for the merge base's run). */
  scoped(prefix: string): StepTimings;
  /** The durations so far, rounded to whole milliseconds, in the order first seen. */
  toJson(): string;
}

/** A step that is running: the intervals its inner steps ran in, relative to the clock. */
interface Frame {
  readonly inner: [number, number][];
}

/** Timings read from `now` (milliseconds); the app passes the clock in. */
export function stepTimings(now: () => number): StepTimings {
  const totals = new Map<string, number>();
  const time = async <T>(stack: Frame[], name: string, step: () => Promise<T>): Promise<T> => {
    const outer = stack.at(-1);
    const frame: Frame = { inner: [] };
    stack.push(frame);
    const started = now();
    try {
      return await step();
    } finally {
      const ended = now();
      stack.splice(stack.lastIndexOf(frame), 1);
      const own = Math.max(0, ended - started - covered(frame.inner));
      totals.set(name, (totals.get(name) ?? 0) + own);
      outer?.inner.push([started, ended]);
    }
  };
  const scoped = (prefix: string): StepTimings => {
    const stack: Frame[] = [];
    return {
      time: (name, step) => time(stack, `${prefix}${name}`, step),
      scoped: (more) => scoped(`${prefix}${more}`),
      toJson,
    };
  };
  const toJson = (): string =>
    JSON.stringify(
      Object.fromEntries([...totals].map(([name, ms]) => [name, Math.round(ms)] as const)),
    );
  return scoped('');
}

/** How long at least one of `intervals` was running: their union's length. */
function covered(intervals: readonly (readonly [number, number])[]): number {
  let total = 0;
  let end = -Infinity;
  for (const [from, to] of intervals.toSorted((a, b) => a[0] - b[0] || a[1] - b[1])) {
    if (to <= end) {
      continue;
    }
    total += to - Math.max(from, end);
    end = to;
  }
  return total;
}

/** Timings that record nothing, for scans run without `--timings`. */
export const NO_TIMINGS: StepTimings = {
  time: (_name, step) => step(),
  scoped: () => NO_TIMINGS,
  toJson: () => '{}',
};
