import { spawn } from 'node:child_process';

/** One run of a tool binary inside a stage. */
export interface ToolRun {
  /** Absolute path of the binary. */
  readonly binary: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  /** The tool's entire environment; nothing is inherited. Default: empty. */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** The tool's name in messages, e.g. `gitleaks`. */
  readonly name: string;
  /** Builds the error to throw, so each caller keeps its own error code. */
  readonly fail: (message: string, cause?: unknown) => Error;
}

const MAX_OUTPUT_CHARS = 2000;

/**
 * Runs a tool without a shell and with only the environment given. Resolves with the start of
 * its standard output (2000 characters at most); rejects with `fail(...)` when it can't start,
 * exits with an error, or runs past its time limit. Its error output is discarded, never quoted:
 * it may hold scanned code or secrets.
 *
 * At the time limit the tool is killed and the call rejects at once: processes the tool started
 * may outlive it and keep its output open, so its exit can't be waited for.
 */
export function runTool(run: ToolRun): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(run.binary, [...run.args], {
      cwd: run.cwd,
      env: { ...run.env },
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text: string) => {
      stdout = (stdout + text).slice(0, MAX_OUTPUT_CHARS);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      child.stdout.destroy();
      reject(run.fail(`${run.name} ran past ${String(run.timeoutMs / 1000)} s.`));
    }, run.timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(run.fail(`Could not start ${run.name} (${run.binary}).`, error));
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        return;
      }
      if (code !== 0) {
        reject(run.fail(`${run.name} exited with code ${String(code)}.`));
      } else {
        resolve(stdout);
      }
    });
  });
}
