import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import { KawalError } from '@kawal/core';
import { PACK_MAX_BYTES } from '@kawal/pipeline';

import { parseScanOutput } from './scan.ts';
import type { ScanOutcome } from './scan.ts';
import { keepPack, readPack, touchPack } from './structure-pack.ts';

/**
 * A disposable VM for one task (ADR-013): Railway Sandboxes in production (`railway-vm.ts`), a
 * fake in tests. Only this interface is used by the rest of the server, so the Railway SDK stays
 * in one module.
 */
export interface DisposableVm {
  /** Runs a shell command; a non-zero exit is a result, not an error. */
  exec(
    command: string,
    timeoutSec: number,
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>;
  /** Writes a file; `data` is a function so an interrupted upload can start over. */
  write(path: string, data: () => AsyncIterable<Uint8Array>): Promise<void>;
  read(path: string): Promise<string>;
  /** Saves this VM's disk under `name`, for new VMs to boot from. */
  checkpoint(name: string): Promise<void>;
  destroy(): Promise<void>;
}

export interface VmProvider {
  /** A fresh VM: from Kawal's checkpoint `from`, or from the plain base image. */
  create(from?: string): Promise<DisposableVm>;
  /** The environment's checkpoints by name. */
  checkpoints(): Promise<{ id: string; name: string }[]>;
  deleteCheckpoint(id: string): Promise<void>;
}

/** What the prepared VM is made of: the CLI bundle, the advisory snapshot, and the setup script. */
export interface VmImageInputs {
  /** Identifies the Kawal code: the deployed commit, or a hash of the bundle. */
  readonly codeId: string;
  /** The advisory snapshot inside, or '' for none. */
  readonly snapshotId: string;
  /** deploy/images/vm/setup.sh. */
  readonly setupScript: string;
  /** A gzipped tar of the Kawal workspace (CLI, rules, gitleaks config). */
  readonly bundle: () => AsyncIterable<Uint8Array>;
  /** A gzipped tar of the advisory folder (`current.json` and the snapshot). */
  readonly advisories: () => AsyncIterable<Uint8Array>;
}

/**
 * A provider that remembers the VMs it created and has not yet destroyed, so a shutdown can destroy
 * the one a scan in progress is using instead of leaving it to Railway's idle timeout.
 */
export function trackVms(provider: VmProvider): {
  readonly provider: VmProvider;
  /** Destroys every tracked VM; failures are ignored. */
  readonly destroyAll: () => Promise<void>;
  readonly count: () => number;
} {
  const live = new Set<DisposableVm>();
  return {
    provider: {
      create: async (from) => {
        const vm = await provider.create(from);
        live.add(vm);
        return {
          exec: (command, timeoutSec) => vm.exec(command, timeoutSec),
          write: (to, data) => vm.write(to, data),
          read: (from) => vm.read(from),
          checkpoint: (name) => vm.checkpoint(name),
          destroy: async () => {
            live.delete(vm);
            await vm.destroy();
          },
        };
      },
      checkpoints: () => provider.checkpoints(),
      deleteCheckpoint: (id) => provider.deleteCheckpoint(id),
    },
    destroyAll: async () => {
      await Promise.all([...live].map((vm) => vm.destroy().catch(() => undefined)));
      live.clear();
    },
    count: () => live.size,
  };
}

const PREFIX = 'kawal-';
const SETUP_TIMEOUT_SEC = 20 * 60;
const SCAN_TIMEOUT_SEC = 30 * 60;

/** The checkpoint name for these inputs: new code, rules, tools, or advisory data, a new name. */
export function vmImageName(
  inputs: Pick<VmImageInputs, 'codeId' | 'snapshotId' | 'setupScript'>,
): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([inputs.codeId, inputs.snapshotId, inputs.setupScript]))
    .digest('hex');
  return `${PREFIX}${hash.slice(0, 24)}`;
}

/**
 * Kawal's prepared VM image, as a checkpoint: reused when it exists, otherwise built from the
 * plain image with deploy/images/vm/setup.sh (pinned, checksummed tools) and saved. Older Kawal
 * checkpoints are deleted afterwards. Returns the checkpoint's name.
 */
export async function ensureVmImage(
  provider: VmProvider,
  inputs: VmImageInputs,
  log: (line: string) => void,
): Promise<string> {
  const name = vmImageName(inputs);
  const existing = await provider.checkpoints();
  if (existing.some((checkpoint) => checkpoint.name === name)) {
    return name;
  }
  // A setup that just failed (a download down, a checksum mismatch) isn't retried by every scan:
  // scans fail fast with the same reason until the pause is over.
  const failed = recentFailures.get(name);
  if (failed !== undefined && Date.now() - failed.at < RETRY_SETUP_AFTER_MS) {
    throw failed.error;
  }
  try {
    return await prepareVmImage(provider, inputs, name, existing, log);
  } catch (error) {
    recentFailures.set(name, {
      at: Date.now(),
      error: error instanceof Error ? error : new Error(String(error)),
    });
    throw error;
  }
}

/** A failed image build is retried after this long, not by every scan. */
const RETRY_SETUP_AFTER_MS = 30 * 60_000;
const recentFailures = new Map<string, { at: number; error: Error }>();

async function prepareVmImage(
  provider: VmProvider,
  inputs: VmImageInputs,
  name: string,
  existing: readonly { id: string; name: string }[],
  log: (line: string) => void,
): Promise<string> {
  log(`vm: preparing Kawal's VM image ${name}…`);
  const started = Date.now();
  const vm = await provider.create();
  try {
    await vm.write('/tmp/kawal-bundle.tgz', inputs.bundle);
    await vm.write('/tmp/kawal-advisories.tgz', inputs.advisories);
    await vm.write('/tmp/kawal-setup.sh', textData(inputs.setupScript));
    const setup = await vm.exec('sh /tmp/kawal-setup.sh', SETUP_TIMEOUT_SEC);
    if (setup.exitCode !== 0 || !setup.stdout.includes('kawal-vm-ready')) {
      throw new KawalError(
        'VM_SETUP_FAILED',
        `Preparing the scan VM failed (exit ${String(setup.exitCode)}${setup.timedOut ? ', timed out' : ''}): ${lastLines(setup.stderr || setup.stdout)}`,
      );
    }
    await vm.checkpoint(name);
  } finally {
    await vm.destroy().catch(() => undefined);
  }
  for (const old of existing.filter((c) => c.name.startsWith(PREFIX) && c.name !== name)) {
    await provider.deleteCheckpoint(old.id).catch(() => undefined);
  }
  log(
    `vm: Kawal's VM image ${name} is ready (${String(Math.round((Date.now() - started) / 1000))} s)`,
  );
  return name;
}

/**
 * One scan in a fresh VM booted from Kawal's image: the checkout (with its git history, for the
 * merge base) and the ignore list go in, `kawal scan --base … --disposable-vm` runs, the result
 * comes out, and the VM is destroyed whatever happened. No App key ever enters the VM. With
 * `remote` (KAWAL_VM_FETCH, SEC-26), the VM fetches the checkout from GitHub itself with a token
 * made for this one fetch: one repository, `contents: read`, held in a file the fetch deletes
 * before git starts, never in a command line or a log, and revoked as soon as the fetch ends; the
 * scan runs afterwards in a separate shell that never had it. Any failure falls back to the upload.
 * The result is read with the same rules as a local scan.
 */
export async function scanInVm(
  provider: VmProvider,
  input: {
    readonly image: string;
    readonly checkout: () => AsyncIterable<Uint8Array>;
    /** Fetch the checkout from GitHub inside the VM instead of uploading it (SEC-26). */
    readonly remote?: VmRemote;
    readonly baseSha: string;
    readonly ignored: readonly string[];
    /** Also write the model's input for the change, for the AI review lane (ADR-016). */
    readonly reviewInput?: boolean;
    /** With `reviewInput`: also the unchanged documentation and callers (`--review-context`, FR-AI-15). */
    readonly reviewContext?: boolean;
    /**
     * Also read the whole repository's structure (`--scope repository`). The VM is new, so the
     * repository's pack on this server goes in with the checkout and the updated one comes back.
     */
    readonly structure?: { readonly packFile: string };
  },
  log: (line: string) => void,
): Promise<ScanOutcome> {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(input.baseSha)) {
    throw new KawalError('SCAN_FAILED', 'The base commit ID is malformed.');
  }
  const timings: string[] = [];
  const steps: Record<string, number> = {};
  let mark = Date.now();
  const step = (name: string) => {
    const now = Date.now();
    timings.push(`${name} ${String(now - mark)} ms`);
    steps[name] = now - mark;
    mark = now;
  };
  const vm = await provider.create(input.image);
  step('create');
  try {
    const fetched = input.remote === undefined ? false : await fetchInVm(vm, input.remote, log);
    if (!fetched) {
      await vm.write('/work/repo.tgz', input.checkout);
    }
    const ignored = JSON.stringify(input.ignored);
    await vm.write('/work/ignored.json', textData(ignored));
    const pack =
      input.structure === undefined ? undefined : await readPack(input.structure.packFile);
    if (pack !== undefined) {
      await vm.write('/work/structure.pack', () => Readable.from([pack]));
    }
    step('upload');
    const run = await vm.exec(
      [
        'set -e',
        ...(fetched
          ? []
          : [
              'rm -rf /work/repo',
              'mkdir -p /work/repo',
              'tar -xzf /work/repo.tgz -C /work/repo --no-same-owner',
            ]),
        'set +e',
        `/opt/node/bin/node /opt/kawal/app/apps/cli/src/main.ts scan /work/repo --base ${input.baseSha} --ignored /work/ignored.json --advisories-dir /opt/kawal/advisories --disposable-vm${input.reviewInput === true ? ' --review-input /work/review-input.json' : ''}${input.reviewInput === true && input.reviewContext === true ? ' --review-context' : ''}${input.structure === undefined ? '' : ' --scope repository --structure-cache /work/structure.pack'} --timings > /work/result.json`,
        'echo "kawal-exit=$?"',
        ...(input.structure === undefined
          ? []
          : [
              // Binary files cannot be read back as text, so the pack comes back as base64.
              'if [ -f /work/structure.pack ]; then base64 -w0 /work/structure.pack > /work/structure.b64; fi',
            ]),
      ].join('\n'),
      SCAN_TIMEOUT_SEC,
    );
    step('scan');
    const exit = /kawal-exit=(\d+)/.exec(run.stdout)?.[1];
    if (run.timedOut || exit === undefined) {
      throw new KawalError(
        'SCAN_FAILED',
        `The scan VM ${run.timedOut ? 'timed out' : 'stopped unexpectedly'}: ${lastLines(run.stderr)}`,
      );
    }
    const stdout = await vm.read('/work/result.json');
    // The model's input is optional: a scan that could not write it still has its result.
    const reviewInput =
      input.reviewInput === true
        ? await vm.read('/work/review-input.json').catch(() => undefined)
        : undefined;
    if (input.structure !== undefined) {
      // From a VM that read hostile content: checked and size-capped before it is kept.
      const encoded = await vm.read('/work/structure.b64').catch(() => undefined);
      if (encoded !== undefined && encoded.length <= (PACK_MAX_BYTES * 4) / 3 + 8) {
        await keepPack(input.structure.packFile, Buffer.from(encoded.trim(), 'base64'));
      }
      await touchPack(input.structure.packFile);
    }
    step('download');
    const outcome = parseScanOutput(Number(exit), stdout, run.stderr, reviewInput);
    // The VM's steps go with the scan's own, for the pull request's timings line (NFR-09).
    return { ...outcome, timings: { ...outcome.timings, vm: { ...steps } } };
  } finally {
    await vm.destroy().catch(() => undefined);
    step('destroy');
    log(`vm: scan timings: ${timings.join(', ')}`);
  }
}

function lastLines(text: string): string {
  return text.trim().split('\n').slice(-3).join(' ').slice(0, 500);
}

/** A small text file as upload data. */
/** What the VM needs to fetch the pull request from GitHub itself (SEC-26). */
export interface VmRemote {
  /** `https://host/owner/name.git`. */
  readonly cloneUrl: string;
  readonly headSha: string;
  readonly baseSha: string;
  /** The history depth the server's own fetch needed to reach the merge base. */
  readonly depth: number;
  /** Makes a token for this one repository with `contents: read`, just for this fetch. */
  readonly token: () => Promise<string>;
  readonly revoke: (token: string) => Promise<void>;
}

const TOKEN_FILE = '/work/.fetch-token';
const FETCH_TIMEOUT_SEC = 5 * 60;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const CLONE_URL =
  /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?\/[A-Za-z0-9_-][A-Za-z0-9._-]*\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/u;

/**
 * The shell that fetches in the VM. Every value in it is checked first (commit IDs, a whole-number
 * depth, a plain https URL), so nothing from outside can change the command. The token is read
 * from its file into a variable, the file is deleted, and git gets it only as an HTTP header in
 * its own environment, as the server's fetch does (checkout.ts). The repository is new, so it has
 * no hooks or config; no system or user git config, no LFS, no submodules, no symlinks.
 */
export function vmFetchScript(remote: VmRemote): string {
  return [
    'set -eu',
    'umask 077',
    `t=$(cat ${TOKEN_FILE})`,
    `rm -f ${TOKEN_FILE}`,
    'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader',
    `export GIT_CONFIG_VALUE_0="Authorization: Basic $(printf 'x-access-token:%s' "$t" | base64 -w0)"`,
    'unset t',
    'export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_LFS_SKIP_SMUDGE=1 HOME=/work/.git-home',
    'mkdir -p /work/.git-home',
    'rm -rf /work/repo',
    'git init -q /work/repo',
    `git -c core.fsmonitor=false -c gc.auto=0 -c maintenance.auto=false -C /work/repo fetch -q --no-tags --no-recurse-submodules --depth=${String(remote.depth)} --end-of-options ${remote.cloneUrl} ${remote.headSha} ${remote.baseSha}`,
    `git -c core.fsmonitor=false -c core.symlinks=false -C /work/repo checkout -q --detach ${remote.headSha}`,
    'echo kawal-fetched',
  ].join('\n');
}

/**
 * Fetches the pull request inside the VM (SEC-26). True when the checkout is in place; false, with
 * a log line that names no URL, token or git output, when the upload should be used instead. The
 * token is revoked whatever happened.
 */
async function fetchInVm(
  vm: DisposableVm,
  remote: VmRemote,
  log: (line: string) => void,
): Promise<boolean> {
  if (
    !SHA.test(remote.headSha) ||
    !SHA.test(remote.baseSha) ||
    !Number.isInteger(remote.depth) ||
    remote.depth < 1 ||
    remote.depth > 2_147_483_647 ||
    !CLONE_URL.test(remote.cloneUrl) ||
    !remote.cloneUrl.endsWith('.git')
  ) {
    log('vm: fetch in the VM skipped: unexpected fetch input; uploading the checkout');
    return false;
  }
  let token: string | undefined;
  try {
    token = await remote.token();
    await vm.write(TOKEN_FILE, textData(token));
    const run = await vm.exec(vmFetchScript(remote), FETCH_TIMEOUT_SEC);
    if (run.exitCode === 0 && run.stdout.includes('kawal-fetched')) {
      return true;
    }
    log(
      `vm: fetch in the VM failed (${run.timedOut ? 'timed out' : `exit ${String(run.exitCode)}`}); uploading the checkout`,
    );
    return false;
  } catch {
    log('vm: fetch in the VM failed; uploading the checkout');
    return false;
  } finally {
    if (token !== undefined) {
      await remote.revoke(token).catch(() => undefined);
    }
  }
}

function textData(text: string): () => AsyncIterable<Uint8Array> {
  return () => Readable.from([Buffer.from(text)]);
}
