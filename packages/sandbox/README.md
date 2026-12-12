# @kawal/sandbox

SandboxRuntime: runs one job stage in an isolated, throwaway environment; M0 ships the
hardened-Docker runtime.

|           |                                                              |
| --------- | ------------------------------------------------------------ |
| Location  | `packages/sandbox`                                           |
| Kind      | package                                                      |
| Status    | In progress (M0): interface and hardened-Docker runtime done |
| Milestone | M0 (Docker); gVisor and microVM runtimes with ADR-009 (M6a)  |

## Requirements covered

| ID     | Status  | Tests                                                                                                                                                          |
| ------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NFR-08 | Partial | `test/docker-isolation.test.ts` (wall-time kill, output cap)                                                                                                   |
| SEC-02 | Partial | `src/docker.test.ts` (flags), `test/docker-isolation.test.ts` (no network, read-only, limits); `src/copies.test.ts`, `src/tool.test.ts` (tools inside a stage) |
| SEC-03 | Partial | `test/docker-isolation.test.ts` (no host secrets reach the stage)                                                                                              |

## Public API

- `SandboxRuntime`, `SandboxSpec`, `SandboxResult`, `SandboxLimits`, `NetworkPolicy`: run one
  stage in a fresh sandbox (ARCHITECTURE §14). `SANDBOX_PATHS`: where the snapshot (`/snapshot`,
  read-only), earlier outputs (`/inputs`, read-only), reference data such as the advisory snapshot (`/data`,
  read-only), this stage's outputs (`/scratch`, the
  only writable mount), and private temporary files (`/tmp`, in memory, never leaving the
  container) appear. `DEFAULT_LIMITS`.
- `checkSpec(spec)`: validates a spec before any runtime acts on it; returns the effective limits.
- `SandboxUser`, `DEFAULT_USER`: the non-root user a stage runs as (uid and gid 65534 by default).
- `createDockerRuntime(options)`, `DockerRuntimeOptions`: the hardened-Docker runtime, for the CLI and development only.
- `dockerRunArgs(spec, limits)`: the exact `docker run` arguments, exported for review and tests.
- `containerNameFilter(name)`: a `docker ps --filter` value that matches exactly one container name (the dot is escaped), used to confirm a forced removal.
- `isDockerAvailable(options)`: whether the Docker daemon answers.

Inside a stage, for analyzers that run third-party tools (secrets, taint):

- `scanCopies(input)`, `CopiesInput`: lets a tool scan exactly the files in scope without
  touching the repository folder. It copies them into a private folder, runs the tool, and removes
  the copies, in runs of at most `batchBytes`, so any amount of code fits the in-memory `/tmp`.
  Only regular files reached through real folders are copied: nothing behind a symbolic link, so
  nothing outside the snapshot (one directory listing per folder checks this, cheap even on Docker
  Desktop's slow mounts). Named files, such as a tool's own ignore files, are never copied.
- `runTool(run)`, `ToolRun`: runs a tool without a shell and with only the environment given,
  with a time limit. At the limit the tool is killed and the call fails at once, without waiting
  for its exit: processes the tool started may outlive it and keep its output open. It returns the
  start of the standard output. The error output is discarded, never quoted, since it may hold
  scanned code. The caller supplies the error to throw, so each analyzer keeps its own error codes.

## What the hardened-Docker runtime enforces

| Control                       | How                                                                                                                                                                                                                                | Proven by                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| No network                    | `--network=none`: only loopback, no DNS, no HTTP, no metadata                                                                                                                                                                      | isolation test                               |
| No host secrets               | Only `spec.env` is passed; the Docker CLI's own environment isn't                                                                                                                                                                  | isolation test                               |
| Read-only system and snapshot | `--read-only`; snapshot and inputs mounted `readonly`                                                                                                                                                                              | isolation test (`EROFS`)                     |
| One writable place            | `/scratch` bind mount; `/tmp` tmpfs with `noexec,nosuid,nodev`                                                                                                                                                                     | isolation test                               |
| Not root, no privileges       | `--user` nobody (65534) by default or a caller-given non-root uid/gid (0 refused), `--cap-drop=ALL`, `no-new-privileges`, default seccomp                                                                                          | isolation test (uid, `CapEff`, `NoNewPrivs`) |
| Resource limits               | memory (no swap), CPU, process count, wall time, output size                                                                                                                                                                       | flags test; wall-time and output tests       |
| Throwaway                     | `--rm`; killed by name on timeout, container removed                                                                                                                                                                               | timeout test                                 |
| Always settles on timeout     | if `docker kill` fails or hangs past `killGraceMs`: kill the client, `docker rm --force` (again after it closes; the result waits until removal is confirmed, else `SANDBOX_CLEANUP_FAILED`); every cleanup command has a deadline | escalation test (fake Docker CLI)            |
| Pinned image, no downloads    | image must be `name@sha256:…` or a local image ID `sha256:…`; `--pull=never`                                                                                                                                                       | spec test                                    |

The isolation test was also run as a control against a plain container, where the probe saw the
network, root, capabilities, and the secret, so its checks really detect leaks.

**Limits of this runtime.** The workload shares the host kernel, so a kernel exploit could escape.
That is why it is for the CLI and development only, never Kawal Cloud (ARCHITECTURE §14.2).
Rootless Docker is recommended but depends on the host's Docker setup, which this package can't
enforce. Write-once scratch is enforced by the stage protocol later, not by the mount.

## Error codes

| Code                     | Meaning                                                               |
| ------------------------ | --------------------------------------------------------------------- |
| `SANDBOX_SPEC_INVALID`   | Bad name, unpinned image, relative or unsafe path, bad env, bad limit |
| `SANDBOX_CLEANUP_FAILED` | After a forced stop, the container could not be confirmed removed     |
| `SANDBOX_UNAVAILABLE`    | The Docker CLI could not be started                                   |
| `SANDBOX_COPY_FAILED`    | `scanCopies` couldn't list or copy the files in scope                 |

## Dependencies

- `@kawal/core`: errors.
- `node:child_process`: driving the Docker CLI without a shell.

## Tests

- `test/docker-isolation.test.ts` needs Docker and the digest-pinned images in `test/images.json`.
  Test runs never download anything: pull the images once with `pnpm test:images` (CI does this
  before `pnpm check`). Without Docker or an image, the test skips and says how to fix it.
- `test/timeout-escalation.test.ts` drives the runtime against a fake Docker CLI
  (`test/bin/fake-docker.ts`) whose `docker kill` fails or hangs, so it runs without Docker.
