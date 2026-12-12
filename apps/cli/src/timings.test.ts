import { describe, expect, it } from 'vitest';

import { NO_TIMINGS, stepTimings } from './timings.ts';

/** A clock the test moves by hand. */
function manualClock(): {
  now: () => number;
  advance: (ms: number) => void;
  wait: (ms: number) => Promise<void>;
} {
  let at = 0;
  const advance = (ms: number): void => {
    at += ms;
  };
  return {
    now: () => at,
    advance,
    wait: (ms) => {
      advance(ms);
      return Promise.resolve();
    },
  };
}

describe('NFR-09: the scan times its steps without touching the result', () => {
  it('counts a nested step under its own name only', async () => {
    const clock = manualClock();
    const timings = stepTimings(clock.now);
    await timings.time('taint', async () => {
      clock.advance(5);
      await timings.time('callGraph', () => clock.wait(30));
      clock.advance(7);
    });
    expect(JSON.parse(timings.toJson())).toEqual({ taint: 12, callGraph: 30 });
  });

  it('adds repeated steps, prefixes the scoped ones, and keeps the time of a failed step', async () => {
    const clock = manualClock();
    const timings = stepTimings(clock.now);
    await timings.time('secrets', () => clock.wait(3));
    await timings.time('secrets', () => clock.wait(4));
    await timings
      .scoped('base.')
      .time('secrets', () => {
        clock.advance(2);
        return Promise.reject(new Error('boom'));
      })
      .catch(() => undefined);
    expect(JSON.parse(timings.toJson())).toEqual({ secrets: 7, 'base.secrets': 2 });
  });

  it('keeps steps that run at the same time apart, with no negative durations', async () => {
    const clock = manualClock();
    const timings = stepTimings(clock.now);
    /** A promise the test resolves by hand, so the steps overlap in a known order. */
    const gate = () => {
      let open = (): void => undefined;
      const done = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { done, open };
    };
    const a = gate();
    const b = gate();
    const head = timings.time('taint', async () => {
      await timings.time('callGraph', () => a.done);
    });
    const baseTimings = timings.scoped('base.');
    const base = baseTimings.time('taint', async () => {
      await baseTimings.time('callGraph', () => b.done);
    });
    clock.advance(30);
    a.open();
    await head;
    clock.advance(20);
    b.open();
    await Promise.all([head, base]);
    const both = JSON.parse(timings.toJson()) as Record<string, number>;
    expect(both).toEqual({ taint: 0, callGraph: 30, 'base.taint': 0, 'base.callGraph': 50 });
    expect(Object.values(both).every((ms) => ms >= 0)).toBe(true);
  });

  it('never gives a negative duration, even for steps overlapping in one scope', async () => {
    const clock = manualClock();
    const timings = stepTimings(clock.now);
    let openA = (): void => undefined;
    let openB = (): void => undefined;
    const outer = timings.time('analyze', async () => {
      clock.advance(5);
      await Promise.all([
        timings.time('a', () => new Promise<void>((resolve) => (openA = resolve))),
        timings.time('b', () => new Promise<void>((resolve) => (openB = resolve))),
      ]);
      clock.advance(7);
    });
    await Promise.resolve();
    clock.advance(30);
    openA();
    await new Promise((resolve) => setImmediate(resolve));
    clock.advance(10);
    openB();
    await outer;
    // Overlap inside one scope is not split exactly (the scan has none), but nothing goes negative.
    const all = JSON.parse(timings.toJson()) as Record<string, number>;
    expect(Object.values(all).every((ms) => ms >= 0)).toBe(true);
    expect(all.b).toBe(40);
  });

  it('records nothing when timings are off', async () => {
    expect(await NO_TIMINGS.time('x', () => Promise.resolve(1))).toBe(1);
    expect(NO_TIMINGS.scoped('base.').toJson()).toBe('{}');
  });
});
