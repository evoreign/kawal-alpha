/** Structured fields attached to a log event. Never put source code, secrets, or tokens here. */
export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

/**
 * Structured logger received by product code (docs/conventions/errors-and-logging.md). Apps
 * create the real implementation; tests use {@link silentLogger} or a recording fake.
 */
export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds `fields` (e.g. `scanId`, `tenantId`) to every event. */
  child(fields: LogFields): Logger;
}

/** A logger that discards everything. */
export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};
