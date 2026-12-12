/**
 * What the worker loop and a shutdown share. The worker takes no new delivery once `stopping` is
 * set, and records which delivery it is working on; a shutdown that has to hand that delivery back
 * sets `handedBack`, so the loop doesn't also record a failure for it when its scan is cut off.
 */
export interface StopSignal {
  stopping: boolean;
  /** The delivery being worked on now. */
  current: string | undefined;
  /** The delivery a shutdown gave back to the inbox. */
  handedBack: string | undefined;
}

export function createStopSignal(): StopSignal {
  return { stopping: false, current: undefined, handedBack: undefined };
}

export interface ShutdownOptions {
  readonly stop: StopSignal;
  /** The worker loop's promise while it runs, else undefined. */
  readonly running: () => Promise<void> | undefined;
  readonly graceMs: number;
  /** Waits for `ms` (a timer; tests inject their own). */
  readonly sleep: (ms: number) => Promise<void>;
  /** Puts a delivery back in the inbox without counting its attempt. */
  readonly handBack: (id: string) => void;
  /** Destroys the VMs scans created. */
  readonly destroyVms: () => Promise<void>;
  /** Stops the AI queue from starting jobs. */
  readonly stopAiQueue: () => void;
  /** Releases the data folder's lock. */
  readonly release: () => void;
  readonly log: (line: string) => void;
}

/**
 * Stops the server cleanly (SIGTERM): the worker takes no new delivery; the one in progress gets
 * `graceMs` to finish; if it doesn't, it is handed back to the inbox without using up an attempt
 * (so redeploys never add up to "gave up") and the VM it uses is destroyed. The AI queue starts no
 * new jobs. Finally the lock is released. The caller exits afterwards. Returns whether the
 * delivery in progress had to be handed back.
 */
export async function shutdown(options: ShutdownOptions): Promise<boolean> {
  const { stop, log } = options;
  stop.stopping = true;
  options.stopAiQueue();
  let handedBack = false;
  const running = options.running();
  if (running !== undefined) {
    const progress = { finished: false };
    const done = running.then(() => {
      progress.finished = true;
    });
    await Promise.race([done, options.sleep(options.graceMs)]);
    const id = stop.current;
    if (!progress.finished && id !== undefined) {
      stop.handedBack = id;
      try {
        options.handBack(id);
        handedBack = true;
        log(`shutdown: gave delivery ${id} back to the inbox; it is tried again after the restart`);
      } catch (error) {
        log(`shutdown: could not hand ${id} back: ${String(error)}`);
      }
    }
  }
  try {
    await options.destroyVms();
  } catch (error) {
    log(`shutdown: could not destroy a scan VM: ${String(error)}`);
  }
  options.release();
  return handedBack;
}
