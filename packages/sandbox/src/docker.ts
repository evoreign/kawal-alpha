import { spawn } from 'node:child_process';

import { KawalError } from '@kawal/core';

import { checkSpec, DEFAULT_USER, SANDBOX_PATHS } from './runtime.ts';
import type { SandboxLimits, SandboxResult, SandboxRuntime, SandboxSpec } from './runtime.ts';

/** How to reach the Docker CLI. The app passes these; packages never read the environment. */
export interface DockerRuntimeOptions {
  /** Docker CLI executable. Default `docker`. */
  readonly dockerPath?: string;
  /**
   * Environment for the Docker CLI process only (PATH, DOCKER_HOST, …). It never reaches the
   * sandbox, which gets only `spec.env`.
   */
  readonly cliEnv?: Readonly<Record<string, string>>;
  /** Arguments placed before every Docker subcommand. Tests use it to run a fake Docker CLI. */
  readonly dockerPrefixArgs?: readonly string[];
  /** After a timeout, how long `docker kill` gets before the runtime force-stops. Default 5 s. */
  readonly killGraceMs?: number;
  /** Deadline for each cleanup command (`kill`, `rm`, `ps`). Default 10 s. */
  readonly cleanupTimeoutMs?: number;
}

/**
 * `docker run` arguments for a hardened sandbox (ARCHITECTURE §14.2, §14.3):
 * no network; read-only root; read-only snapshot and inputs; one writable scratch mount; a small
 * non-executable /tmp; non-root user; every capability dropped; no privilege escalation; Docker's
 * default seccomp profile; memory (no swap), CPU, and process limits; no inherited environment.
 * Exported so the flags can be reviewed and tested without Docker.
 */
export function dockerRunArgs(spec: SandboxSpec, limits: SandboxLimits): string[] {
  const mount = (source: string, target: string, readonly: boolean): string[] => [
    '--mount',
    `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`,
  ];
  return [
    'run',
    '--rm',
    `--name=${spec.name}`,
    '--pull=never',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    `--user=${String((spec.user ?? DEFAULT_USER).uid)}:${String((spec.user ?? DEFAULT_USER).gid)}`,
    `--memory=${String(limits.memoryMb)}m`,
    `--memory-swap=${String(limits.memoryMb)}m`,
    `--cpus=${String(limits.cpus)}`,
    `--pids-limit=${String(limits.pids)}`,
    `--tmpfs=${SANDBOX_PATHS.tmp}:rw,noexec,nosuid,nodev,size=${String(limits.tmpMb)}m`,
    '--hostname=sandbox',
    '--ipc=private',
    `--workdir=${SANDBOX_PATHS.snapshot}`,
    ...mount(spec.snapshotDir, SANDBOX_PATHS.snapshot, true),
    ...(spec.inputsDir === undefined ? [] : mount(spec.inputsDir, SANDBOX_PATHS.inputs, true)),
    ...(spec.dataDir === undefined ? [] : mount(spec.dataDir, SANDBOX_PATHS.data, true)),
    ...mount(spec.scratchDir, SANDBOX_PATHS.scratch, false),
    ...Object.entries(spec.env ?? {})
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    '--entrypoint',
    spec.command[0] ?? '',
    spec.image,
    ...spec.command.slice(1),
  ];
}

/**
 * The hardened-Docker runtime: for the CLI and development only, never Kawal Cloud, because the
 * workload shares the host kernel (ARCHITECTURE §14.2). It drives the Docker CLI without a shell.
 * The image must already be present (`--pull=never`), so a run never downloads anything.
 */
export function createDockerRuntime(options: DockerRuntimeOptions = {}): SandboxRuntime {
  const docker = options.dockerPath ?? 'docker';
  const cliEnv = { ...options.cliEnv };
  const prefix = options.dockerPrefixArgs ?? [];
  const killGraceMs = options.killGraceMs ?? 5000;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 10_000;

  const runDocker = (args: readonly string[]) =>
    spawn(docker, [...prefix, ...args], { env: cliEnv, shell: false, windowsHide: true });

  /**
   * Runs a cleanup command with a deadline. Its stdout is read (capped) so the pipe can't fill
   * up; stderr is discarded. Resolves with code null if it couldn't start or hit the deadline.
   */
  const helper = (args: readonly string[]): Promise<{ code: number | null; stdout: string }> =>
    new Promise((resolve) => {
      const command = spawn(docker, [...prefix, ...args], {
        env: cliEnv,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const output = capped(4096);
      command.stdout.on('data', output.add);
      const deadline = setTimeout(() => {
        command.kill('SIGKILL');
      }, cleanupTimeoutMs);
      const done = (code: number | null): void => {
        clearTimeout(deadline);
        resolve({ code, stdout: output.text() });
      };
      command.once('error', () => {
        done(null);
      });
      command.once('close', done);
    });

  /**
   * Removes a container by name and confirms it is gone. `rm --force` fails harmlessly when
   * `--rm` already removed it, so a failure is checked against `ps`: the container counts as
   * removed only if Docker answers and lists nothing by that name.
   */
  const removeContainer = async (name: string): Promise<boolean> => {
    if ((await helper(['rm', '--force', name])).code === 0) {
      return true;
    }
    const listed = await helper(['ps', '--all', '--quiet', '--filter', containerNameFilter(name)]);
    return listed.code === 0 && listed.stdout.trim() === '';
  };

  return {
    name: 'docker-hardened',
    run: (spec) => {
      // `network` can only be `none` in M0 (see NetworkPolicy), which --network=none enforces.
      const limits = checkSpec(spec);
      return new Promise<SandboxResult>((resolve, reject) => {
        const child = runDocker(dockerRunArgs(spec, limits));
        const stdout = capped(limits.outputBytes);
        const stderr = capped(limits.outputBytes);
        child.stdout.on('data', stdout.add);
        child.stderr.on('data', stderr.add);
        child.stdin.end();

        let timedOut = false;
        let closed = false;
        let forced = false;
        let grace: ReturnType<typeof setTimeout> | undefined;
        // Last resort: stop waiting on the client and remove the container by name. If the
        // container didn't exist yet, it could still start after the client is gone, so it is
        // removed again once the client has closed.
        const forceStop = (): void => {
          if (closed || forced) {
            return;
          }
          forced = true;
          child.kill('SIGKILL');
          void removeContainer(spec.name);
        };
        const timer = setTimeout(() => {
          timedOut = true;
          // Stopping only the docker CLI client would leave the container running: kill it by name.
          void helper(['kill', spec.name]).then(({ code }) => {
            if (code !== 0) {
              forceStop();
            }
          });
          grace = setTimeout(forceStop, killGraceMs);
        }, limits.wallTimeMs);

        child.once('error', (error) => {
          clearTimeout(timer);
          clearTimeout(grace);
          reject(
            new KawalError('SANDBOX_UNAVAILABLE', `Could not run "${docker}".`, { cause: error }),
          );
        });
        child.once('close', (code) => {
          closed = true;
          clearTimeout(timer);
          clearTimeout(grace);
          const result: SandboxResult = {
            // 137 is SIGKILL (timeout or out of memory): report "killed", not a normal exit.
            exitCode: timedOut || code === null || code === 137 ? null : code,
            timedOut,
            stdout: stdout.text(),
            stderr: stderr.text(),
            truncated: stdout.truncated() || stderr.truncated(),
          };
          if (!forced) {
            resolve(result);
            return;
          }
          // After a force-stop the stage isn't over until its container is confirmed gone: it
          // may have been created after the first removal attempt.
          void removeContainer(spec.name).then((removed) => {
            if (removed) {
              resolve(result);
            } else {
              reject(
                new KawalError(
                  'SANDBOX_CLEANUP_FAILED',
                  `Sandbox container "${spec.name}" may still be running; remove it with \`docker rm --force ${spec.name}\`.`,
                ),
              );
            }
          });
        });
      });
    },
  };
}

/**
 * A `docker ps --filter` value matching exactly the container `name`. Docker treats the value as a
 * regular expression; names allow letters, digits, `_`, `.` and `-` (checkSpec), and only `.` is
 * special there, so it is escaped: `job.a` must not match `jobXa`.
 */
export function containerNameFilter(name: string): string {
  return `name=^${name.replaceAll('.', '\\.')}$`;
}

/** Whether the Docker daemon answers. Lets callers and tests skip cleanly without Docker. */
export function isDockerAvailable(options: DockerRuntimeOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(options.dockerPath ?? 'docker', ['version', '--format', '{{.Server.Os}}'], {
      env: { ...options.cliEnv },
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once('error', () => {
      resolve(false);
    });
    child.once('close', (code) => {
      resolve(code === 0);
    });
  });
}

function capped(maxBytes: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  let cut = false;
  return {
    add: (chunk: Buffer): void => {
      const room = maxBytes - size;
      if (room <= 0) {
        cut = true;
        return;
      }
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      cut ||= kept.length < chunk.length;
      chunks.push(kept);
      size += kept.length;
    },
    text: (): string => Buffer.concat(chunks).toString('utf8'),
    truncated: (): boolean => cut,
  };
}
