import { encodeMessage, MessageDecoder } from '@kawal/adapter-sdk';
import type { MessageIo } from '@kawal/adapter-sdk';
import { KawalError, validateAdapterMessage, validateAdapterResult } from '@kawal/core';
import type {
  AdapterMethod,
  AdapterMethodResults,
  DetectParams,
  InitializeParams,
  NormalizeSliceParams,
} from '@kawal/core';

/** The params each adapter-protocol method takes. */
export interface AdapterMethodParams {
  initialize: InitializeParams;
  detect: DetectParams;
  normalizeSlice: NormalizeSliceParams;
  shutdown: undefined;
}

interface Pending {
  readonly method: AdapterMethod;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: KawalError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * The host's side of one adapter connection. Every message from the adapter is untrusted: it is
 * validated against the schema, and each result against the method that was requested. A broken
 * stream, an unknown response ID, or a request from the adapter ends the connection; a result
 * that doesn't match its method fails only that request.
 */
export class AdapterConnection {
  readonly #io: MessageIo;
  readonly #pending = new Map<number, Pending>();
  readonly #timedOut = new Set<number>();
  readonly #closeOnInputEnd: boolean;
  #nextId = 1;
  #closed: KawalError | undefined;

  /**
   * With `closeOnInputEnd: false`, the end of the adapter's output doesn't close the connection;
   * the owner calls `close` with a better reason (e.g. the process exit code and stderr).
   */
  constructor(io: MessageIo, options: { readonly closeOnInputEnd?: boolean } = {}) {
    this.#io = io;
    this.#closeOnInputEnd = options.closeOnInputEnd ?? true;
    void this.#read();
  }

  /** Why the connection ended, or undefined while it is open. */
  get closedReason(): KawalError | undefined {
    return this.#closed;
  }

  request<M extends AdapterMethod>(
    method: M,
    params: AdapterMethodParams[M],
    timeoutMs: number,
  ): Promise<AdapterMethodResults[M]> {
    if (this.#closed !== undefined) {
      return Promise.reject(this.#closed);
    }
    const id = this.#nextId++;
    return new Promise<AdapterMethodResults[M]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#timedOut.add(id);
        reject(
          new KawalError(
            'ADAPTER_TIMEOUT',
            `Adapter did not answer ${method} within ${String(timeoutMs)} ms.`,
          ),
        );
      }, timeoutMs);
      this.#pending.set(id, {
        method,
        resolve: resolve as (result: unknown) => void,
        reject,
        timer,
      });
      const message =
        params === undefined
          ? { jsonrpc: '2.0', id, method }
          : { jsonrpc: '2.0', id, method, params };
      try {
        this.#io.write(encodeMessage(message));
      } catch (error) {
        this.close(
          new KawalError('ADAPTER_EXITED', 'Could not write to the adapter.', { cause: error }),
        );
      }
    });
  }

  /** Ends the connection and rejects every pending request with `reason`. Idempotent. */
  close(reason: KawalError): void {
    if (this.#closed !== undefined) {
      return;
    }
    this.#closed = reason;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    this.#pending.clear();
  }

  async #read(): Promise<void> {
    const decoder = new MessageDecoder();
    try {
      for await (const chunk of this.#io.input) {
        for (const raw of decoder.push(chunk)) {
          this.#receive(raw);
        }
        if (this.#closed !== undefined) {
          return;
        }
      }
      if (this.#closeOnInputEnd) {
        this.close(new KawalError('ADAPTER_EXITED', 'The adapter closed its output.'));
      }
    } catch (error) {
      this.close(
        error instanceof KawalError
          ? error
          : new KawalError('ADAPTER_EXITED', 'Reading from the adapter failed.', { cause: error }),
      );
    }
  }

  #receive(raw: unknown): void {
    const checked = validateAdapterMessage(raw);
    if (!checked.ok) {
      const first = checked.error[0];
      throw protocolError(
        `invalid message (${first === undefined ? 'unknown' : `${first.path || '/'} ${first.message}`}).`,
      );
    }
    const message = checked.value;
    if ('method' in message) {
      throw protocolError(`adapters may not send requests (got ${message.method}).`);
    }
    const id = message.id;
    if (typeof id !== 'number' || !this.#pending.has(id)) {
      if (typeof id === 'number' && this.#timedOut.delete(id)) {
        return; // A late answer to a request that already timed out.
      }
      throw protocolError(`response for unknown request ${JSON.stringify(id)}.`);
    }
    const pending = this.#pending.get(id);
    this.#pending.delete(id);
    if (pending === undefined) {
      return;
    }
    clearTimeout(pending.timer);
    if ('error' in message) {
      pending.reject(
        new KawalError(
          'ADAPTER_REQUEST_FAILED',
          `Adapter failed ${pending.method} (${String(message.error.code)}): ${message.error.message}`,
        ),
      );
      return;
    }
    const result = validateAdapterResult(pending.method, message.result);
    if (result.ok) {
      pending.resolve(result.value);
    } else {
      pending.reject(
        protocolError(
          `${pending.method} result is invalid: ${result.error.map((issue) => `${issue.path || '/'} ${issue.message}`).join('; ')}.`,
        ),
      );
    }
  }
}

function protocolError(message: string): KawalError {
  return new KawalError('ADAPTER_PROTOCOL_ERROR', `Adapter protocol: ${message}`);
}
