import { readFileSync } from 'node:fs';
import path from 'node:path';

import { KawalError } from '@kawal/core';
import type { CheckConclusion } from '@kawal/github';

import { loadAiConfig } from './ai-config.ts';
import type { AiReviewConfig } from './ai-config.ts';
import { loadAuthorScope } from './author-scope.ts';
import type { AuthorScope } from './author-scope.ts';

/** kawal-server's settings, from environment variables. Secrets are read from files, never from chat or the repo. */
export interface ServerConfig {
  readonly appId: string;
  /** The App private key (PEM), from `KAWAL_PRIVATE_KEY` or the file `KAWAL_PRIVATE_KEY_FILE`. */
  readonly privateKey: string;
  /** The webhook secret, from `KAWAL_WEBHOOK_SECRET` or the file `KAWAL_WEBHOOK_SECRET_FILE`. */
  readonly webhookSecret: string;
  readonly port: number;
  readonly host: string;
  /** Holds the state database and temporary checkouts. */
  readonly dataDir: string;
  /** Where advisory snapshots are: `KAWAL_ADVISORIES_DIR`, else `advisories` in the data folder. */
  readonly advisoriesDir: string;
  /**
   * How often the server downloads fresh advisory data, in hours (also at startup when there is
   * none yet); 0 leaves it to `kawal advisories update` run by hand.
   */
  readonly advisoriesUpdateHours: number;
  readonly apiUrl: string;
  /** Repositories are fetched from `<gitUrl>/<owner>/<repo>.git`. */
  readonly gitUrl: string;
  /** The Kawal CLI entry point that runs scans. */
  readonly cliPath: string;
  /** The check's conclusion when Kawal can't finish a scan (FR-APP-03). */
  readonly onError: CheckConclusion;
  /** Repositories larger than this (as GitHub reports them) are not fetched. */
  readonly maxRepoMb: number;
  /** How often missed pull request events are looked for, in minutes; 0 turns it off. */
  readonly reconcileMinutes: number;
  /** On SIGTERM, how long the delivery being handled gets to finish before it is handed back. */
  readonly shutdownGraceSeconds: number;
  /**
   * How long a pull request event waits for further pushes before it is scanned (ADR-013): a burst
   * of pushes becomes one scan of the latest commit. 0 scans at once.
   */
  readonly quietSeconds: number;
  /** Development only: scan without the sandbox. Secrets and code rules are then not checked. */
  readonly unsafeNoSandbox: boolean;
  /**
   * Where scans run: `docker` (the hardened Docker sandbox, the default), `railway` (a fresh
   * Railway Sandbox VM per scan, ADR-013), or `none` (no sandbox, `KAWAL_UNSAFE_NO_SANDBOX=1`).
   */
  readonly sandbox: 'docker' | 'railway' | 'none';
  /**
   * In `railway` mode, always use a VM, even for changes that need neither gitleaks nor Opengrep
   * (only dependency files, or nothing in scope).
   */
  readonly vmAlways: boolean;
  /** Size of each scan VM in `railway` mode. */
  readonly vm: { readonly cpu: number; readonly memoryGB: number };
  /**
   * What a pull-request scan reads for structure (ADR-019, `KAWAL_PR_SCOPE`): `change` (the
   * default) only the changed files, `repository` also the whole repository's routes, call graph
   * and imports, kept in a cache per repository. Step 1: it changes no finding.
   */
  readonly prScope: 'change' | 'repository';
  /**
   * `KAWAL_VM_FETCH=on` (SEC-26): in `railway` mode the scan VM fetches the pull request from
   * GitHub with a one-repository, read-only token revoked right after, instead of the server
   * uploading it. Off by default; any failure falls back to the upload.
   */
  readonly vmFetch: boolean;
  /** The AI review lane (ADR-016); undefined unless `KAWAL_AI_REVIEW=on`. */
  readonly ai: AiReviewConfig | undefined;
  /** Whose pull requests are reviewed (FR-APP-15): `KAWAL_AUTHORS`; every author unless it names some. */
  readonly authors: AuthorScope;
}

const ON_ERROR: readonly CheckConclusion[] = ['neutral', 'failure', 'action_required'];

export function loadServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  const required = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === '') {
      throw new KawalError('SERVER_CONFIG_INVALID', `${name} is not set.`);
    }
    return value;
  };
  /**
   * A secret from a file (`<name>_FILE`, for hosts with secret files) or from the variable itself
   * (`<name>`, for hosts like Railway that give secrets as variables). One of the two, not both.
   */
  const secret = (name: string): string => {
    const value = env[name];
    const file = env[`${name}_FILE`];
    if (value !== undefined && value !== '' && file !== undefined && file !== '') {
      throw new KawalError('SERVER_CONFIG_INVALID', `Set ${name} or ${name}_FILE, not both.`);
    }
    if (value !== undefined && value !== '') {
      // A PEM key pasted on one line, with "\n" for each line break, works too.
      return value.replace(/\\n/g, '\n').trim();
    }
    const path = required(`${name}_FILE`);
    try {
      return readFileSync(path, 'utf8').trim();
    } catch (error) {
      throw new KawalError('SERVER_CONFIG_INVALID', `${name}_FILE: cannot read ${path}.`, {
        cause: error,
      });
    }
  };
  // KAWAL_PORT, else the port the host gives (Railway sets PORT), else 3000.
  const port = Number(env.KAWAL_PORT ?? env.PORT ?? '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_PORT must be a port number.');
  }
  const quietSeconds = Number(env.KAWAL_QUIET_SECONDS ?? '45');
  if (!Number.isInteger(quietSeconds) || quietSeconds < 0 || quietSeconds > 3600) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_QUIET_SECONDS must be a whole number of seconds from 0 to 3600 (0 scans at once).',
    );
  }
  const reconcileMinutes = Number(env.KAWAL_RECONCILE_MINUTES ?? '15');
  if (!Number.isInteger(reconcileMinutes) || reconcileMinutes < 0 || reconcileMinutes > 1440) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_RECONCILE_MINUTES must be a whole number of minutes from 0 to 1440 (0 turns it off).',
    );
  }
  const shutdownGraceSeconds = Number(env.KAWAL_SHUTDOWN_GRACE_SECONDS ?? '8');
  if (
    !Number.isInteger(shutdownGraceSeconds) ||
    shutdownGraceSeconds < 0 ||
    shutdownGraceSeconds > 300
  ) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_SHUTDOWN_GRACE_SECONDS must be a whole number of seconds from 0 to 300.',
    );
  }
  const dataDir = path.resolve(required('KAWAL_DATA_DIR'));
  const advisoriesUpdateHours = Number(env.KAWAL_ADVISORIES_UPDATE_HOURS ?? '24');
  if (
    !Number.isInteger(advisoriesUpdateHours) ||
    advisoriesUpdateHours < 0 ||
    advisoriesUpdateHours > 168
  ) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_ADVISORIES_UPDATE_HOURS must be a whole number of hours from 0 to 168 (0 turns it off).',
    );
  }
  // KAWAL_SANDBOX decides; without it, KAWAL_UNSAFE_NO_SANDBOX=1 (the server image's default for
  // hosts without Docker) means no sandbox.
  const sandbox = (env.KAWAL_SANDBOX ??
    (env.KAWAL_UNSAFE_NO_SANDBOX === '1' ? 'none' : 'docker')) as ServerConfig['sandbox'];
  if (!['docker', 'railway', 'none'].includes(sandbox)) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_SANDBOX must be docker, railway, or none.',
    );
  }
  if (sandbox === 'railway') {
    if ((env.RAILWAY_API_TOKEN ?? '') === '') {
      throw new KawalError(
        'SERVER_CONFIG_INVALID',
        'KAWAL_SANDBOX=railway needs RAILWAY_API_TOKEN: an account or workspace API token from Railway.',
      );
    }
    if ((env.RAILWAY_TOKEN ?? '') !== '') {
      throw new KawalError(
        'SERVER_CONFIG_INVALID',
        'Unset RAILWAY_TOKEN: it is a project token and would take precedence over RAILWAY_API_TOKEN.',
      );
    }
  }
  const vm = {
    cpu: Number(env.KAWAL_VM_CPU ?? '2'),
    memoryGB: Number(env.KAWAL_VM_MEMORY_GB ?? '2'),
  };
  if (!(vm.cpu > 0 && vm.memoryGB > 0)) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_VM_CPU and KAWAL_VM_MEMORY_GB must be positive.',
    );
  }
  const maxRepoMb = Number(env.KAWAL_MAX_REPO_MB ?? '2048');
  if (!Number.isInteger(maxRepoMb) || maxRepoMb < 1) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'KAWAL_MAX_REPO_MB must be a whole number of megabytes.',
    );
  }
  const vmFetch = (env.KAWAL_VM_FETCH ?? 'off').trim();
  if (vmFetch !== 'on' && vmFetch !== 'off') {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_VM_FETCH must be on or off.');
  }
  const prScope = env.KAWAL_PR_SCOPE ?? 'change';
  if (prScope !== 'change' && prScope !== 'repository') {
    throw new KawalError('SERVER_CONFIG_INVALID', 'KAWAL_PR_SCOPE must be change or repository.');
  }
  const onError = (env.KAWAL_ON_ERROR ?? 'neutral') as CheckConclusion;
  if (!ON_ERROR.includes(onError)) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      `KAWAL_ON_ERROR must be one of ${ON_ERROR.join(', ')}.`,
    );
  }
  const webhookSecret = secret('KAWAL_WEBHOOK_SECRET');
  if (webhookSecret.length < 20) {
    throw new KawalError(
      'SERVER_CONFIG_INVALID',
      'The webhook secret must be at least 20 characters (use a random one).',
    );
  }
  return {
    appId: required('KAWAL_APP_ID'),
    privateKey: secret('KAWAL_PRIVATE_KEY'),
    webhookSecret,
    port,
    // On a host that gives a PORT, the platform's proxy must reach the server: all interfaces.
    host: env.KAWAL_HOST ?? (env.PORT === undefined ? '127.0.0.1' : '0.0.0.0'),
    dataDir,
    advisoriesDir: env.KAWAL_ADVISORIES_DIR ?? path.join(dataDir, 'advisories'),
    advisoriesUpdateHours,
    apiUrl: env.KAWAL_GITHUB_API_URL ?? 'https://api.github.com',
    gitUrl: (env.KAWAL_GITHUB_GIT_URL ?? 'https://github.com').replace(/\/+$/, ''),
    cliPath: env.KAWAL_CLI ?? path.resolve(import.meta.dirname, '../../cli/src/main.ts'),
    onError,
    maxRepoMb,
    reconcileMinutes,
    shutdownGraceSeconds,
    quietSeconds,
    unsafeNoSandbox: sandbox === 'none',
    sandbox,
    vm,
    vmAlways: env.KAWAL_VM_ALWAYS === '1',
    prScope,
    vmFetch: vmFetch === 'on',
    ai: loadAiConfig(env, secret),
    authors: loadAuthorScope(env),
  };
}

/**
 * The environment for child processes (git, the CLI): only what they need to run. The server's
 * own settings, and anything else in its environment, never reach them.
 */
export function childEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const keep =
    /^(?:PATH|Path|PATHEXT|SystemRoot|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|XDG_CACHE_HOME|DOCKER_HOST|DOCKER_CONFIG|DOCKER_CONTEXT|DOCKER_CERT_PATH|DOCKER_TLS_VERIFY|LANG|LC_ALL)$/;
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => keep.test(entry[0]) && entry[1] !== undefined,
    ),
  );
}
