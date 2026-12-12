import { KawalError } from '@kawal/core';

/** Where mounts appear inside every sandbox, whatever the runtime. */
export const SANDBOX_PATHS = {
  /** The repository snapshot: read-only. */
  snapshot: '/snapshot',
  /** Outputs of earlier stages: read-only. */
  inputs: '/inputs',
  /** Reference data the stage reads, e.g. the advisory snapshot: read-only. */
  data: '/data',
  /** This stage's outputs: the only writable mount. */
  scratch: '/scratch',
  /** Private temporary files, in memory (tmpfs): they never leave the container. */
  tmp: '/tmp',
} as const;

/**
 * Network access for a stage (ARCHITECTURE §14.1). M0 defines only `none`, the analyze stage's
 * policy; the fetch and resolve stages add allowlisted egress later.
 */
export interface NetworkPolicy {
  readonly kind: 'none';
}

/** Resource limits. Exceeding one ends the stage with a partial result, never a crash (NFR-08). */
export interface SandboxLimits {
  readonly memoryMb: number;
  /** CPU cores, e.g. 1 or 0.5. */
  readonly cpus: number;
  /** Maximum number of processes and threads (stops fork bombs). */
  readonly pids: number;
  readonly wallTimeMs: number;
  /** Per stream; output beyond it is dropped and `truncated` is set. */
  readonly outputBytes: number;
  /** Size of the writable, non-executable `/tmp`. */
  readonly tmpMb: number;
}

/** Limits for a stage that doesn't set its own: 2 GiB, 1 CPU, 256 processes, 10 minutes. */
export const DEFAULT_LIMITS: SandboxLimits = {
  memoryMb: 2048,
  cpus: 1,
  pids: 256,
  wallTimeMs: 10 * 60 * 1000,
  outputBytes: 16 * 1024 * 1024,
  tmpMb: 256,
};

/** One stage to run. */
export interface SandboxSpec {
  /**
   * Unique name for this run, used to find and kill it on timeout. The caller generates it:
   * packages don't create random IDs (determinism rules).
   */
  readonly name: string;
  /**
   * Image pinned by content: a registry digest (`repo@sha256:…`) or a local image ID
   * (`sha256:…`, e.g. a locally built stage image). Either way every run uses exactly the same bytes.
   */
  readonly image: string;
  /** Program and arguments inside the sandbox; never interpreted by a shell. */
  readonly command: readonly string[];
  /** Absolute host directory mounted read-only at `/snapshot`. */
  readonly snapshotDir: string;
  /** Absolute host directory mounted read-only at `/inputs`. Optional. */
  readonly inputsDir?: string;
  /** Absolute host directory mounted read-only at `/data`. Optional. */
  readonly dataDir?: string;
  /** Absolute host directory mounted writable at `/scratch`. */
  readonly scratchDir: string;
  /** The stage's entire environment. Nothing is inherited from the host. */
  readonly env?: Readonly<Record<string, string>>;
  readonly network: NetworkPolicy;
  readonly limits?: Partial<SandboxLimits>;
  /**
   * The unprivileged user the stage runs as. Default: nobody (65534:65534). A caller may pass the
   * host user's IDs so the mounts can stay private to that user. Root (0) is always refused.
   */
  readonly user?: SandboxUser;
}

/** A numeric user and group ID for the stage's processes. */
export interface SandboxUser {
  readonly uid: number;
  readonly gid: number;
}

/** The stage's default user: "nobody" (65534:65534), which owns nothing on the host. */
export const DEFAULT_USER: SandboxUser = { uid: 65534, gid: 65534 };

/** How a stage ended. */
export interface SandboxResult {
  /** Process exit code, or null if it was killed. */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  /** True if stdout or stderr went over `outputBytes` and was cut. */
  readonly truncated: boolean;
}

/**
 * Runs one job stage in a fresh, isolated environment that is destroyed when the stage ends
 * (ARCHITECTURE §14). Implementations: hardened Docker (M0, CLI and development), gVisor and
 * microVM (Kawal Cloud and Self-Hosted, chosen in ADR-009).
 */
export interface SandboxRuntime {
  /** Recorded in scan metadata, e.g. `docker-hardened`. */
  readonly name: string;
  run(spec: SandboxSpec): Promise<SandboxResult>;
}

const DIGEST_PINNED = /^(?:[a-z0-9][a-z0-9._/:-]*@)?sha256:[0-9a-f]{64}$/;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Checks a spec before any runtime acts on it. Throws `SANDBOX_SPEC_INVALID`. */
export function checkSpec(spec: SandboxSpec): SandboxLimits {
  const problems: string[] = [];
  if (!NAME.test(spec.name)) {
    problems.push(`name "${spec.name}" must be 1-63 letters, digits, "_", "." or "-"`);
  }
  if (!DIGEST_PINNED.test(spec.image)) {
    problems.push(
      `image "${spec.image}" must be pinned by content (name@sha256:<64 hex> or sha256:<64 hex>)`,
    );
  }
  if (spec.command.length === 0) {
    problems.push('command must not be empty');
  }
  for (const [label, dir] of [
    ['snapshotDir', spec.snapshotDir],
    ['scratchDir', spec.scratchDir],
    ['inputsDir', spec.inputsDir],
    ['dataDir', spec.dataDir],
  ] as const) {
    if (dir !== undefined && !isAbsoluteHostPath(dir)) {
      problems.push(`${label} must be an absolute host path`);
    }
    if (dir?.includes(',') === true) {
      problems.push(`${label} must not contain ","`);
    }
  }
  for (const name of Object.keys(spec.env ?? {})) {
    if (!ENV_NAME.test(name)) {
      problems.push(`environment variable name "${name}" is invalid`);
    }
  }
  const user = spec.user ?? DEFAULT_USER;
  for (const id of [user.uid, user.gid]) {
    if (!Number.isInteger(id) || id <= 0 || id > 0xffffffff) {
      problems.push(`user IDs must be positive integers (never root), got ${String(id)}`);
    }
  }
  const limits = { ...DEFAULT_LIMITS, ...spec.limits };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isFinite(value) || value <= 0) {
      problems.push(`limits.${key} must be a positive number`);
    }
  }
  if (problems.length > 0) {
    throw new KawalError('SANDBOX_SPEC_INVALID', `Invalid sandbox spec: ${problems.join('; ')}.`);
  }
  return limits;
}

function isAbsoluteHostPath(dir: string): boolean {
  return dir.startsWith('/') || /^[A-Za-z]:[\\/]/.test(dir);
}
