import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ServiceState } from '@kawal/state';

import { AiQueue } from './ai-queue.ts';
import { createStopSignal, shutdown } from './shutdown.ts';
import { trackVms } from './vm.ts';
import type { DisposableVm, VmProvider } from './vm.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-shutdown-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const never = new Promise<never>(() => undefined);

function fakeVm(): DisposableVm & { destroyed: number } {
  const vm = {
    destroyed: 0,
    exec: () => never,
    write: () => Promise.resolve(),
    read: () => Promise.resolve(''),
    checkpoint: () => Promise.resolve(),
    destroy: () => {
      vm.destroyed += 1;
      return Promise.resolve();
    },
  };
  return vm;
}

describe('G1: shutting down on SIGTERM', () => {
  it('hands back an unfinished delivery without counting an attempt', async () => {
    const state = new ServiceState(path.join(dir, 'kawal.db'), () => 1_000);
    state.accept('d-1', 'check_run', '{}');
    const delivery = state.next();
    expect(delivery?.attempts).toBe(1);
    const stop = createStopSignal();
    stop.current = 'd-1';
    const events: string[] = [];
    const handedBack = await shutdown({
      stop,
      running: () => never, // the scan never finishes within the grace period
      graceMs: 8_000,
      sleep: () => Promise.resolve(), // the grace period passes at once
      handBack: (id) => {
        events.push(`handBack ${id}`);
        state.handBack(id);
      },
      destroyVms: () => {
        events.push('destroyVms');
        return Promise.resolve();
      },
      stopAiQueue: () => {
        events.push('stopAiQueue');
      },
      release: () => {
        events.push('release');
      },
      log: () => undefined,
    });
    expect(handedBack).toBe(true);
    expect(stop.handedBack).toBe('d-1');
    expect(events).toEqual(['stopAiQueue', 'handBack d-1', 'destroyVms', 'release']);
    // Pending again and taken back at once, with the attempt not counted: the retry is attempt 1.
    expect(state.next()?.attempts).toBe(1);
    state.close();
  });

  it('lets a delivery that finishes within the grace period finish', async () => {
    const stop = createStopSignal();
    stop.current = 'd-1';
    let resolveRun: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    const handedBack = await shutdown({
      stop,
      running: () => running,
      graceMs: 8_000,
      sleep: () => {
        resolveRun(); // it finishes while the grace period runs
        return never;
      },
      handBack: () => {
        throw new Error('must not hand back');
      },
      destroyVms: () => Promise.resolve(),
      stopAiQueue: () => undefined,
      release: () => undefined,
      log: () => undefined,
    });
    expect(handedBack).toBe(false);
  });

  it('destroys a tracked VM, stops the AI queue, and the worker takes no new delivery', async () => {
    const vm = fakeVm();
    const provider: VmProvider = {
      create: () => Promise.resolve(vm),
      checkpoints: () => Promise.resolve([]),
      deleteCheckpoint: () => Promise.resolve(),
    };
    const tracked = trackVms(provider);
    await tracked.provider.create();
    expect(tracked.count()).toBe(1);

    const queue = new AiQueue(1);
    const started: string[] = [];
    const stop = createStopSignal();
    await shutdown({
      stop,
      running: () => undefined,
      graceMs: 0,
      sleep: () => Promise.resolve(),
      handBack: () => undefined,
      destroyVms: tracked.destroyAll,
      stopAiQueue: () => {
        queue.stop();
      },
      release: () => undefined,
      log: () => undefined,
    });
    expect(vm.destroyed).toBe(1);
    expect(tracked.count()).toBe(0);
    queue.add('k', () => {
      started.push('k');
      return Promise.resolve();
    });
    expect(started).toEqual([]);
    expect(stop.stopping).toBe(true);
  });
});
