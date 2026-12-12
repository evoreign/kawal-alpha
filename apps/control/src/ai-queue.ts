/** What a running job can ask about itself. */
export interface AiJobHandle {
  /** True once a newer job for the same key was added: this one should stop before its next step. */
  readonly superseded: () => boolean;
}

interface Entry {
  readonly key: string;
  readonly job: (handle: AiJobHandle) => Promise<void>;
  readonly onDropped: (() => void) | undefined;
  superseded: boolean;
}

/**
 * A small in-process queue for AI reviews (ADR-016, wave 2). The static scan and its comments are the
 * product's fast path; a slow or rate-limited model must not hold a scan worker, so the AI review
 * waits here for one of a few slots instead. Jobs never throw into the queue: each one handles its
 * own failures. A restart drops waiting jobs; the next push (or `/kawal review`) asks again.
 *
 * Jobs are keyed (A4: one per pull request). A new job for a key replaces a waiting one, whose
 * `onDropped` runs; a running job for the key is told it is superseded, and the new one waits until
 * it ends, so two jobs for one key never run at once.
 */
export class AiQueue {
  private readonly running = new Map<string, Entry>();
  private waiting: Entry[] = [];
  private idle: (() => void)[] = [];
  private stopped = false;

  private readonly slots: number;
  private readonly onError: (error: unknown) => void;

  constructor(slots: number, onError: (error: unknown) => void = () => undefined) {
    this.slots = slots;
    this.onError = onError;
  }

  /** Starts the job now if a slot is free, otherwise when one is. Returns at once. */
  add(key: string, job: (handle: AiJobHandle) => Promise<void>, onDropped?: () => void): void {
    const older = this.waiting.find((entry) => entry.key === key);
    if (older !== undefined) {
      this.waiting = this.waiting.filter((entry) => entry !== older);
      older.superseded = true;
      try {
        older.onDropped?.();
      } catch (error) {
        this.onError(error);
      }
    }
    const running = this.running.get(key);
    if (running !== undefined) {
      running.superseded = true;
    }
    this.waiting.push({ key, job, onDropped, superseded: false });
    this.pump();
  }

  /**
   * Shutdown: no waiting job starts from now on (running ones end or are cut off). The next start
   * completes the AI checks these left open (`completeInterruptedAiReviews`).
   */
  stop(): void {
    this.stopped = true;
  }

  /** How many jobs run or wait. */
  get size(): number {
    return this.running.size + this.waiting.length;
  }

  /** Resolves when nothing runs or waits (for tests and a clean shutdown). */
  drained(): Promise<void> {
    return this.size === 0
      ? Promise.resolve()
      : new Promise((resolve) => {
          this.idle.push(resolve);
        });
  }

  private pump(): void {
    while (!this.stopped && this.running.size < this.slots) {
      const entry = this.waiting.find((candidate) => !this.running.has(candidate.key));
      if (entry === undefined) {
        break;
      }
      this.waiting = this.waiting.filter((candidate) => candidate !== entry);
      this.running.set(entry.key, entry);
      void entry
        .job({ superseded: () => entry.superseded })
        .catch(this.onError)
        .finally(() => {
          this.running.delete(entry.key);
          this.pump();
          if (this.size === 0) {
            const done = this.idle;
            this.idle = [];
            for (const resolve of done) {
              resolve();
            }
          }
        });
    }
  }
}
