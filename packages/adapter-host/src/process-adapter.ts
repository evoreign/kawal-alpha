import { spawn } from 'node:child_process';

import { isProtocolCompatible, PROTOCOL_VERSION } from '@kawal/adapter-sdk';
import type { LanguageAdapter } from '@kawal/adapter-sdk';
import { KawalError } from '@kawal/core';

import { AdapterConnection } from './connection.ts';
import { checkDetection } from './detection.ts';

/** How to start an out-of-process adapter. Comes from Kawal's configuration, never the repo. */
export interface ProcessAdapterSpec {
  /** Executable to run, without a shell. */
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  /** The adapter's entire environment. Nothing is inherited from the host. Default: empty. */
  readonly env?: Readonly<Record<string, string>>;
  /** Per request, including initialize. Default 30 s. */
  readonly requestTimeoutMs?: number;
  /** How long `close` waits for a clean exit before killing the process. Default 5 s. */
  readonly shutdownTimeoutMs?: number;
}

/** An out-of-process adapter, used like an in-process one. `close` must be called when done. */
export interface ProcessAdapter extends LanguageAdapter {
  close(): Promise<void>;
}

const STDERR_TAIL_CHARS = 2000;

/**
 * Starts an adapter process and completes the `initialize` handshake (ARCHITECTURE §7.3). The
 * process gets no shell and only the environment in `spec.env`. Its results are validated before
 * use. In M0 it runs directly on the host; the `sandbox` package will isolate it later (§14).
 */
export async function launchProcessAdapter(spec: ProcessAdapterSpec): Promise<ProcessAdapter> {
  const requestTimeoutMs = spec.requestTimeoutMs ?? 30_000;
  const shutdownTimeoutMs = spec.shutdownTimeoutMs ?? 5000;
  let child;
  try {
    child = spawn(spec.command, [...(spec.args ?? [])], {
      cwd: spec.cwd,
      env: { ...spec.env },
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    // Some failures (a path through a file, on Linux) are thrown here instead of emitted as an
    // `error` event later; both end as the same launch failure.
    throw new KawalError('ADAPTER_LAUNCH_FAILED', `Could not start adapter "${spec.command}".`, {
      cause: error,
    });
  }

  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => {
    stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
  });
  // A write after the process died surfaces through the connection, not as an uncaught error.
  child.stdin.on('error', () => undefined);

  // The `close` handler below ends the connection, with the exit code and stderr.
  const connection = new AdapterConnection(
    {
      input: child.stdout,
      write: (bytes) => {
        child.stdin.write(bytes);
      },
    },
    { closeOnInputEnd: false },
  );
  const exited = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      connection.close(
        new KawalError('ADAPTER_LAUNCH_FAILED', `Could not start adapter "${spec.command}".`, {
          cause: error,
        }),
      );
      resolve();
    });
    // `close`, not `exit`: it fires after stdout and stderr have ended, so every final response
    // has been read and the stderr tail is complete.
    child.once('close', (code, signal) => {
      const how = signal === null ? `code ${String(code)}` : `signal ${signal}`;
      const tail = stderrTail.trim();
      connection.close(
        new KawalError(
          'ADAPTER_EXITED',
          `Adapter "${spec.command}" exited with ${how}.${tail === '' ? '' : ` stderr: ${tail}`}`,
        ),
      );
      resolve();
    });
  });
  const kill = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await exited;
  };

  let info;
  try {
    info = await connection.request(
      'initialize',
      { protocolVersion: PROTOCOL_VERSION },
      requestTimeoutMs,
    );
    if (!isProtocolCompatible(info.protocolVersion, PROTOCOL_VERSION)) {
      throw new KawalError(
        'ADAPTER_PROTOCOL_ERROR',
        `Adapter "${info.id}" speaks protocol ${info.protocolVersion}, not ${PROTOCOL_VERSION}.`,
      );
    }
  } catch (error) {
    await kill();
    throw error;
  }

  const { id, version, protocolVersion, coverage } = info;
  return {
    id,
    version,
    protocolVersion,
    coverage: () => structuredClone(coverage),
    detect: async ({ files }) => {
      const detection = await connection.request('detect', { files: [...files] }, requestTimeoutMs);
      return checkDetection(id, detection, files);
    },
    normalizeSlice: async (input) => {
      const { path, source, range } = input;
      const result = await connection.request(
        'normalizeSlice',
        { path, source, range: { startLine: range.startLine, endLine: range.endLine } },
        requestTimeoutMs,
      );
      return result.normalized;
    },
    close: async () => {
      if (connection.closedReason === undefined) {
        try {
          await connection.request('shutdown', undefined, shutdownTimeoutMs);
          child.stdin.end();
          await Promise.race([exited, delay(shutdownTimeoutMs)]);
        } catch {
          // Unresponsive or already broken: fall through to kill.
        }
      }
      connection.close(new KawalError('ADAPTER_EXITED', `Adapter "${id}" was closed.`));
      await kill();
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
