import { describe, expect, it } from 'vitest';

import { AiQueue } from './ai-queue.ts';
import type { AiJobHandle } from './ai-queue.ts';

const gate = (): { promise: Promise<void>; open: () => void } => {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

describe('FR-AI-14: the AI review waits in its own queue', () => {
  it('returns at once and runs at most the allowed number of jobs together', async () => {
    const queue = new AiQueue(2);
    const gates = [gate(), gate(), gate()];
    const started: number[] = [];
    gates.forEach((g, i) => {
      queue.add(`pr-${String(i)}`, async () => {
        started.push(i);
        await g.promise;
      });
    });
    expect(started).toEqual([0, 1]);
    expect(queue.size).toBe(3);
    gates[0]?.open();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual([0, 1, 2]);
    gates[1]?.open();
    gates[2]?.open();
    await queue.drained();
    expect(queue.size).toBe(0);
  });

  it('reports a failing job and keeps going', async () => {
    const errors: unknown[] = [];
    const queue = new AiQueue(1, (error) => errors.push(error));
    let ran = false;
    queue.add('a', () => Promise.reject(new Error('boom')));
    queue.add('b', () => {
      ran = true;
      return Promise.resolve();
    });
    await queue.drained();
    expect(errors).toHaveLength(1);
    expect(ran).toBe(true);
  });

  it('A4: a newer job for the same pull request replaces a waiting one, and the old one is dropped', async () => {
    const queue = new AiQueue(1);
    const first = gate();
    const ran: string[] = [];
    const dropped: string[] = [];
    queue.add('other', async () => {
      await first.promise;
    });
    queue.add(
      'pr-1',
      () => {
        ran.push('old');
        return Promise.resolve();
      },
      () => dropped.push('old'),
    );
    queue.add('pr-1', () => {
      ran.push('new');
      return Promise.resolve();
    });
    expect(dropped).toEqual(['old']);
    first.open();
    await queue.drained();
    expect(ran).toEqual(['new']);
  });

  it('A4: a running job is told it is superseded, and two jobs for one pull request never overlap', async () => {
    const queue = new AiQueue(3);
    const gateOne = gate();
    let active = 0;
    let peak = 0;
    let sawSuperseded = false;
    const job = (log?: (superseded: boolean) => void) => async (handle: AiJobHandle) => {
      active += 1;
      peak = Math.max(peak, active);
      await gateOne.promise;
      log?.(handle.superseded());
      active -= 1;
    };
    queue.add(
      'pr-1',
      job((s) => (sawSuperseded = s)),
    );
    queue.add('pr-1', job());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(active).toBe(1);
    gateOne.open();
    await queue.drained();
    expect(sawSuperseded).toBe(true);
    expect(peak).toBe(1);
  });
});
