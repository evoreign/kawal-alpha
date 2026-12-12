import type { ScanTimings } from './scan.ts';

/**
 * Where one pull request's time goes (NFR-09), logged as one line when its work is done:
 * `worker: <label>: timings {...}`, durations in milliseconds. Steps run one after another, so
 * each `lap` is the time since the previous one.
 */
export interface PrTimings {
  /** Records the time since the previous lap (or the start) under `name`. */
  lap(name: string): void;
  /** Records a duration measured elsewhere. */
  set(name: string, ms: number): void;
  /** Adds the scan's own steps: the VM's and the analyze stage's (`stage`). */
  addScan(timings: ScanTimings | undefined): void;
  /** The log line's JSON, with `total` since the start. */
  json(): string;
}

/** The VM's step names as the timings line names them. */
const VM_STEPS: Readonly<Record<string, string>> = {
  create: 'vmCreate',
  upload: 'upload',
  scan: 'analyze',
  download: 'download',
};

export function prTimings(now: () => number): PrTimings {
  const start = now();
  let mark = start;
  const steps: Record<string, number> = {};
  let stage: Readonly<Record<string, number>> | undefined;
  return {
    lap: (name) => {
      const at = now();
      steps[name] = at - mark;
      mark = at;
    },
    set: (name, ms) => {
      steps[name] = Math.round(ms);
    },
    addScan: (timings) => {
      for (const [name, ms] of Object.entries(timings?.vm ?? {})) {
        const key = VM_STEPS[name];
        if (key !== undefined) {
          steps[key] = ms;
        }
      }
      stage = timings?.stage;
    },
    json: () =>
      JSON.stringify({
        ...steps,
        total: now() - start,
        ...(stage === undefined ? {} : { stage }),
      }),
  };
}
