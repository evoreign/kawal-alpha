/** Options for {@link KawalError}. */
export interface KawalErrorOptions {
  /** The underlying error, when wrapping. */
  readonly cause?: unknown;
}

/**
 * Base class for every error Kawal throws. `code` is a stable UPPER_SNAKE_CASE identifier that
 * callers may branch on; never reuse a code for a different meaning
 * (docs/conventions/errors-and-logging.md).
 */
export class KawalError extends Error {
  override readonly name: string = 'KawalError';
  readonly code: string;

  constructor(code: string, message: string, options: KawalErrorOptions = {}) {
    super(message, 'cause' in options ? { cause: options.cause } : undefined);
    if (!/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(code)) {
      throw new TypeError(`KawalError code must be UPPER_SNAKE_CASE, got "${code}"`);
    }
    this.code = code;
  }
}

/** True when `value` is a {@link KawalError}, optionally with the given code. */
export function isKawalError(value: unknown, code?: string): value is KawalError {
  return value instanceof KawalError && (code === undefined || value.code === code);
}
