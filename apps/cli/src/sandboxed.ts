import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  chown,
  copyFile,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { KawalError, validateScanResult } from '@kawal/core';
import type { ScanResult } from '@kawal/core';
import { createDockerRuntime, DEFAULT_USER, SANDBOX_PATHS } from '@kawal/sandbox';
import type { SandboxUser } from '@kawal/sandbox';
import type { GitleaksTool } from '@kawal/secrets';
import type { OpengrepTool } from '@kawal/taint';

import type { AnalyzeJob } from './job.ts';
import { keepReturnedPack, PACK_FILE } from './structure.ts';

/** Locally built analyze-stage image (`pnpm images:build`). */
export const DEFAULT_ANALYZE_IMAGE = 'kawal-analyze:dev';
/** gitleaks and Kawal's files for it, where `deploy/images/analyze/Dockerfile` puts them. */
export const IMAGE_GITLEAKS: GitleaksTool = {
  binary: '/usr/local/bin/gitleaks',
  config: '/opt/kawal/gitleaks.toml',
  emptyIgnoreFile: '/opt/kawal/empty.gitleaksignore',
};
/** Opengrep, unpacked at build time, and Kawal's rules, where the Dockerfile puts them. */
export const IMAGE_OPENGREP: OpengrepTool = {
  binary: '/opt/opengrep/opengrep.bin',
  rules: '/opt/kawal/rules',
};
/** The job file the stage reads from `/inputs`. */
export const JOB_FILE = 'job.json';
/** The result file the stage writes to `/scratch`. */
export const RESULT_FILE = 'result.json';
/** Stage output is untrusted: anything larger is refused unread. */
const MAX_RESULT_BYTES = 64 * 1024 * 1024;

/** How a sandboxed scan runs: which image, the Docker CLI's environment, and the snapshot. */
export interface SandboxOptions {
  /** Image tag or ID. A tag is resolved to its content ID once, and the run uses the ID. */
  readonly image: string;
  /** Environment for the Docker CLI only; the stage itself gets none of it. */
  readonly dockerEnv: Readonly<Record<string, string>>;
  /** The advisory snapshot folder, mounted read-only at `/data`, when the job uses one. */
  readonly snapshotDir?: string;
  /**
   * The repository's structure pack on the host (ADR-019), for a run that builds the whole
   * repository's structure: it goes in read-only, and the updated pack the stage writes to
   * `/scratch` is checked (size, format) before it replaces this file.
   */
  readonly structurePack?: string;
}

/**
 * Runs the analyze stage in the hardened-Docker sandbox (ARCHITECTURE §14.1): the checkout is
 * mounted read-only, the job goes in through `/inputs`, the result comes back through `/scratch`,
 * and the stage has no network and no environment. The result is treated as untrusted: size-
 * capped and validated against the scan-result schema before it is returned.
 */
export async function analyzeInSandbox(
  root: string,
  job: AnalyzeJob,
  options: SandboxOptions,
): Promise<ScanResult> {
  const image = resolveImage(options);
  // mkdtemp creates both directories private to this user (0700); they stay that way.
  const inputsDir = await mkdtemp(path.join(tmpdir(), 'kawal-inputs-'));
  const scratchDir = await mkdtemp(path.join(tmpdir(), 'kawal-scratch-'));
  let snapshotCopy: string | undefined;
  try {
    await writeFile(path.join(inputsDir, JOB_FILE), JSON.stringify(job), { mode: 0o600 });
    const packFile = job.wholeRepository === true ? options.structurePack : undefined;
    if (packFile !== undefined) {
      await copyFile(packFile, path.join(inputsDir, PACK_FILE)).catch(() => undefined);
      await chmod(path.join(inputsDir, PACK_FILE), 0o600).catch(() => undefined);
    }
    const user = await stageUser([inputsDir, scratchDir]);
    let dataDir: string | undefined;
    if (job.advisories && options.snapshotDir !== undefined) {
      const plan = await planSnapshotMount(options.snapshotDir, {
        asRoot: process.getuid?.() === 0,
        readableByOthers,
      });
      if (plan === 'copy') {
        snapshotCopy = await privateSnapshotCopy(options.snapshotDir, DEFAULT_USER, chown);
      }
      dataDir = snapshotCopy ?? options.snapshotDir;
    }

    const runtime = createDockerRuntime({ cliEnv: options.dockerEnv });
    const run = await runtime.run({
      name: `kawal-analyze-${randomUUID()}`,
      image,
      command: ['node', '/app/apps/cli/src/main.ts', '__stage', 'analyze'],
      snapshotDir: root,
      inputsDir,
      scratchDir,
      ...(dataDir === undefined ? {} : { dataDir }),
      network: { kind: 'none' },
      ...(user === undefined ? {} : { user }),
    });
    if (run.timedOut) {
      throw new KawalError('STAGE_TIMEOUT', 'The analyze stage ran past its time limit.');
    }
    if (run.exitCode !== 0) {
      throw new KawalError(
        'STAGE_FAILED',
        `The analyze stage failed (exit ${String(run.exitCode)}): ${run.stderr.trim().slice(-2000)}`,
      );
    }
    const result = await readResult(path.join(scratchDir, RESULT_FILE));
    if (packFile !== undefined) {
      // Written by a process that read the repository: kept only if it is a well-formed pack.
      await keepReturnedPack(packFile, path.join(scratchDir, PACK_FILE));
    }
    return result;
  } finally {
    await rm(inputsDir, { recursive: true, force: true });
    await rm(scratchDir, { recursive: true, force: true });
    if (snapshotCopy !== undefined) {
      await rm(snapshotCopy, { recursive: true, force: true });
    }
  }
}

/**
 * How the advisory snapshot reaches the stage at `/data`. It is mounted as it is, except in one
 * case: when the CLI runs as root, the stage runs as nobody (never root), and nobody can't read a
 * snapshot whose permissions keep other users out. Then the stage gets a private copy owned by
 * nobody, and the host snapshot's permissions are left alone.
 */
export async function planSnapshotMount(
  snapshotDir: string,
  host: {
    readonly asRoot: boolean;
    readonly readableByOthers: (dir: string) => Promise<boolean>;
  },
): Promise<'direct' | 'copy'> {
  return host.asRoot && !(await host.readableByOthers(snapshotDir)) ? 'copy' : 'direct';
}

/** Whether users other than the owner can list `dir` and read every file in it (POSIX modes). */
export async function readableByOthers(dir: string): Promise<boolean> {
  if (((await stat(dir)).mode & 0o005) !== 0o005) {
    return false;
  }
  for (const name of await readdir(dir)) {
    const info = await stat(path.join(dir, name));
    if (info.isFile() && (info.mode & 0o004) === 0) {
      return false;
    }
  }
  return true;
}

/**
 * Copies the snapshot's files into a new private folder (0700, files 0600) owned by `owner`, for
 * the stage to read; the caller removes it after the run.
 */
export async function privateSnapshotCopy(
  snapshotDir: string,
  owner: SandboxUser,
  setOwner: (file: string, uid: number, gid: number) => Promise<void>,
): Promise<string> {
  const copy = await mkdtemp(path.join(tmpdir(), 'kawal-advisories-'));
  try {
    for (const name of await readdir(snapshotDir)) {
      const source = path.join(snapshotDir, name);
      if ((await stat(source)).isFile()) {
        const target = path.join(copy, name);
        await copyFile(source, target);
        await chmod(target, 0o600);
        await setOwner(target, owner.uid, owner.gid);
      }
    }
    await setOwner(copy, owner.uid, owner.gid);
    return copy;
  } catch (error) {
    await rm(copy, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Who the stage runs as, chosen so the job and scratch directories can stay private (0700) to the
 * host user while the stage can still read and write them:
 * - POSIX, normal user: the stage runs as the same unprivileged uid/gid, which also lets it read
 *   a checkout that isn't world-readable.
 * - POSIX, root: never run the stage as root; give the directories to nobody and run as nobody.
 * - Windows (Docker Desktop maps file access for the container): the sandbox default, nobody.
 */
async function stageUser(dirs: readonly string[]): Promise<SandboxUser | undefined> {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) {
    return undefined;
  }
  if (uid !== 0 && gid !== 0) {
    return { uid, gid };
  }
  for (const dir of dirs) {
    await chown(dir, DEFAULT_USER.uid, DEFAULT_USER.gid);
    for (const entry of await readdir(dir)) {
      await chown(path.join(dir, entry), DEFAULT_USER.uid, DEFAULT_USER.gid);
    }
  }
  return DEFAULT_USER;
}

/** A Docker daemon that doesn't answer must not hang the CLI. */
const INSPECT_TIMEOUT_MS = 30_000;

function resolveImage(options: SandboxOptions): string {
  const inspected = spawnSync(
    'docker',
    ['image', 'inspect', '--format', '{{.Id}}', options.image],
    {
      env: options.dockerEnv,
      encoding: 'utf8',
      windowsHide: true,
      timeout: INSPECT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    },
  );
  if (inspected.error !== undefined || inspected.signal !== null) {
    throw new KawalError(
      'SANDBOX_UNAVAILABLE',
      `Docker did not answer \`docker image inspect\` within ${String(INSPECT_TIMEOUT_MS / 1000)} s, or could not be started. Start Docker, or scan without the sandbox: --no-sandbox.`,
      { cause: inspected.error },
    );
  }
  const id = inspected.stdout.trim();
  if (inspected.status !== 0 || !/^sha256:[0-9a-f]{64}$/.test(id)) {
    throw new KawalError(
      'SANDBOX_IMAGE_MISSING',
      `Image "${options.image}" is not available. Build it with \`pnpm images:build\` (needs Docker), or scan without the sandbox: --no-sandbox.`,
    );
  }
  return id;
}

async function readResult(file: string): Promise<ScanResult> {
  const info = await stat(file).catch(() => undefined);
  if (info?.isFile() !== true) {
    throw new KawalError('STAGE_OUTPUT_INVALID', 'The analyze stage wrote no result.');
  }
  if (info.size > MAX_RESULT_BYTES) {
    throw new KawalError(
      'STAGE_OUTPUT_INVALID',
      `The analyze result is over ${String(MAX_RESULT_BYTES)} bytes.`,
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new KawalError('STAGE_OUTPUT_INVALID', 'The analyze result is not valid JSON.');
  }
  const checked = validateScanResult(data);
  if (!checked.ok) {
    throw new KawalError(
      'STAGE_OUTPUT_INVALID',
      `The analyze result breaks its schema: ${checked.error.map((i) => `${i.path || '/'} ${i.message}`).join('; ')}`,
    );
  }
  return checked.value;
}

/** The analyze stage's entry inside the image: `/inputs/job.json` in, `/scratch/result.json` out. */
export async function runAnalyzeStage(
  analyzeJob: (data: unknown) => Promise<ScanResult>,
  dirs: { readonly inputs: string; readonly scratch: string } = SANDBOX_PATHS,
): Promise<void> {
  const data: unknown = JSON.parse(await readFile(path.join(dirs.inputs, JOB_FILE), 'utf8'));
  const result = await analyzeJob(data);
  await writeFile(path.join(dirs.scratch, RESULT_FILE), JSON.stringify(result));
}
