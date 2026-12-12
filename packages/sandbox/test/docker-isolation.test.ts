// Proves the hardened-Docker sandbox isolates a stage (ROADMAP M0 exit criterion: no network, no
// secrets). Runs a probe inside a real container. Skips, with a message, when Docker is missing.
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { containerNameFilter, createDockerRuntime, isDockerAvailable } from '../src/docker.ts';
import type { SandboxSpec } from '../src/runtime.ts';
import images from './images.json' with { type: 'json' };

/** node:24-alpine, pinned in images.json. Update the digest deliberately, like any dependency. */
const IMAGE = images.node;
const HOST_SECRET = 'kawal-host-secret-value';
const cliEnv = { ...process.env, KAWAL_TEST_SECRET: HOST_SECRET } as Record<string, string>;
const runtime = createDockerRuntime({ cliEnv });

// Test runs need no network: the image must already be present (`pnpm test:images`).
const docker =
  (await isDockerAvailable({ cliEnv })) &&
  spawnSync('docker', ['image', 'inspect', IMAGE], { env: cliEnv, stdio: 'ignore' }).status === 0;
if (!docker) {
  process.stderr.write(
    'Skipping sandbox isolation tests: Docker is not available or the test image is missing. Run `pnpm test:images`.\n',
  );
}

const PROBE = `
import fs from 'node:fs';
import os from 'node:os';
import dns from 'node:dns/promises';
const tryWrite = (p) => { try { fs.writeFileSync(p, 'x'); return 'ok'; } catch (e) { return e.code; } };
const tryFetch = async (url) => {
  try { await fetch(url, { signal: AbortSignal.timeout(3000) }); return 'ok'; }
  catch (e) { return 'blocked'; }
};
const status = fs.readFileSync('/proc/self/status', 'utf8');
const r = {
  uid: process.getuid(),
  env: process.env,
  capEff: /CapEff:\\s*(\\S+)/.exec(status)[1],
  noNewPrivs: /NoNewPrivs:\\s*(\\d)/.exec(status)[1],
  readSnapshot: fs.readFileSync('/snapshot/hello.txt', 'utf8'),
  writeRoot: tryWrite('/evil'),
  writeSnapshot: tryWrite('/snapshot/evil'),
  writeScratch: tryWrite('/scratch/out.txt'),
  writeTmp: tryWrite('/tmp/t'),
  interfaces: Object.keys(os.networkInterfaces()),
  http: await tryFetch('http://1.1.1.1'),
  metadata: await tryFetch('http://169.254.169.254/latest/meta-data/'),
};
try { await dns.lookup('example.com'); r.dns = 'ok'; } catch (e) { r.dns = e.code; }
console.log(JSON.stringify(r));
`;

let snapshotDir: string;
let scratchDir: string;
let counter = 0;

const run = (command: string[], extra: Partial<SandboxSpec> = {}) =>
  runtime.run({
    name: `kawal-test-${String(process.pid)}-${String(++counter)}`,
    image: IMAGE,
    command,
    snapshotDir,
    scratchDir,
    env: { STAGE: 'analyze' },
    network: { kind: 'none' },
    limits: { wallTimeMs: 60_000 },
    ...extra,
  });

beforeAll(async () => {
  if (!docker) {
    return;
  }
  snapshotDir = await mkdtemp(path.join(tmpdir(), 'kawal-snap-'));
  scratchDir = await mkdtemp(path.join(tmpdir(), 'kawal-scratch-'));
  await writeFile(path.join(snapshotDir, 'hello.txt'), 'from the repository');
  await writeFile(path.join(snapshotDir, 'probe.mjs'), PROBE);
  // The sandbox user is "nobody": it must be able to read the snapshot and write scratch.
  await chmod(snapshotDir, 0o755);
  await chmod(path.join(snapshotDir, 'hello.txt'), 0o644);
  await chmod(path.join(snapshotDir, 'probe.mjs'), 0o644);
  await chmod(scratchDir, 0o777);
});

afterAll(async () => {
  if (docker) {
    await rm(snapshotDir, { recursive: true, force: true });
    await rm(scratchDir, { recursive: true, force: true });
  }
});

describe.skipIf(!docker)('SEC-02, SEC-03: the analyze-stage sandbox isolates the stage', () => {
  let probe: Record<string, unknown>;

  beforeAll(async () => {
    const result = await run(['node', '/snapshot/probe.mjs']);
    expect(result.exitCode, result.stderr).toBe(0);
    probe = JSON.parse(result.stdout) as Record<string, unknown>;
  }, 120_000);

  it('has no network: no interfaces but loopback, no DNS, no HTTP', () => {
    expect(probe.interfaces).toEqual(['lo']);
    expect(probe.dns).not.toBe('ok');
    expect(probe.http).toBe('blocked');
  });

  it('cannot reach the cloud instance-metadata endpoint', () => {
    expect(probe.metadata).toBe('blocked');
  });

  it('sees no host secrets, only the environment it was given', () => {
    expect(JSON.stringify(probe.env)).not.toContain(HOST_SECRET);
    expect(probe.env).not.toHaveProperty('KAWAL_TEST_SECRET');
    expect(probe.env).toHaveProperty('STAGE', 'analyze');
  });

  it('runs as an unprivileged user with no capabilities and no privilege escalation', () => {
    expect(probe.uid).toBe(65534);
    expect(probe.capEff).toBe('0000000000000000');
    expect(probe.noNewPrivs).toBe('1');
  });

  it('can read the snapshot but write only to scratch and /tmp', async () => {
    expect(probe.readSnapshot).toBe('from the repository');
    expect(probe.writeRoot).toBe('EROFS');
    expect(probe.writeSnapshot).toBe('EROFS');
    expect(probe.writeTmp).toBe('ok');
    expect(probe.writeScratch).toBe('ok');
    expect(await readFile(path.join(scratchDir, 'out.txt'), 'utf8')).toBe('x');
  });
});

describe.skipIf(!docker)('NFR-08: limits end a stage cleanly', () => {
  it('kills a stage that runs past its wall-time limit and removes the container', async () => {
    const name = `kawal-test-timeout-${String(process.pid)}`;
    const result = await run(['node', '-e', 'setTimeout(() => {}, 120000)'], {
      name,
      limits: { wallTimeMs: 2000 },
    });
    expect(result).toMatchObject({ timedOut: true, exitCode: null });
    const left = spawnSync('docker', ['ps', '-aq', '--filter', `name=^${name}$`], {
      env: cliEnv,
      encoding: 'utf8',
    });
    expect(left.stdout.trim()).toBe('');
  }, 60_000);

  it('selects only the exact container by name when checking cleanup', { timeout: 60_000 }, () => {
    const base = `kawal-test-${String(process.pid)}`;
    const exact = `${base}.a`;
    const lookalike = `${base}Xa`;
    const docker = (...args: string[]) =>
      spawnSync('docker', args, { env: cliEnv, encoding: 'utf8' }).stdout.trim();
    // Created, never started: nothing runs.
    const exactId = docker('create', '--name', exact, '--network=none', IMAGE);
    const lookalikeId = docker('create', '--name', lookalike, '--network=none', IMAGE);
    try {
      const listed = docker(
        'ps',
        '--all',
        '--quiet',
        '--no-trunc',
        '--filter',
        containerNameFilter(exact),
      );
      expect(listed).toBe(exactId);
      expect(listed).not.toContain(lookalikeId);
    } finally {
      docker('rm', '--force', exact, lookalike);
    }
  });

  it('cuts output beyond the limit and says so', async () => {
    const result = await run(['node', '-e', "process.stdout.write('x'.repeat(100000))"], {
      limits: { wallTimeMs: 60_000, outputBytes: 1000 },
    });
    expect(result.stdout).toHaveLength(1000);
    expect(result.truncated).toBe(true);
  }, 60_000);
});
