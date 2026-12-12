import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { createDockerRuntime } from '../src/docker.ts';

const FAKE_DOCKER = path.resolve(import.meta.dirname, 'bin/fake-docker.ts');
const IMAGE = `node@sha256:${'a'.repeat(64)}`;
const NAME = 'kawal-test-escalation';
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-fake-docker-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * Starting the fake Docker CLI is a Node process start, which can take well over a second when the
 * whole suite runs in parallel; the cleanup budget must leave room for that, or a fast `rm` is
 * killed before it runs. Only the "everything hangs" case wants a short budget.
 */
function runWithFake(
  kill: 'fail' | 'hang',
  removal: 'ok' | 'gone' | 'stuck' | 'hang',
  cleanupTimeoutMs = 5000,
  wallTimeMs = 200,
) {
  const log = path.join(dir, 'calls.log');
  const runtime = createDockerRuntime({
    dockerPath: process.execPath,
    dockerPrefixArgs: [FAKE_DOCKER, log, kill, removal],
    killGraceMs: 300,
    cleanupTimeoutMs,
  });
  const result = runtime.run({
    name: NAME,
    image: IMAGE,
    command: ['node'],
    snapshotDir: dir,
    scratchDir: dir,
    network: { kind: 'none' },
    limits: { wallTimeMs },
  });
  return { result, calls: async () => (await readFile(log, 'utf8')).trim().split('\n') };
}

const withCode = (code: string): Error =>
  expect.toSatisfy((error: unknown) => isKawalError(error, code)) as Error;

describe('NFR-08: a timed-out stage always settles, even if docker kill fails', () => {
  it.each(['fail', 'hang'] as const)(
    'force-stops when docker kill %ss and reports only after the container is removed',
    async (kill) => {
      // The fake `run` logs once its Node process has started, which can take over a second under
      // load. A 200 ms stage limit plus the 300 ms grace would force-stop it before it logs, so
      // this case gives the stage 3 s: still a timeout, and the run line is always written.
      const { result, calls } = runWithFake(kill, 'ok', 5000, 3000);
      expect(await result).toMatchObject({ timedOut: true, exitCode: null });
      const log = await calls();
      // Each fake docker call is its own process, so under load its log lines can land in any
      // order: only that the container was started is checked, not that it came first.
      expect(log.some((line) => line.startsWith('run '))).toBe(true);
      expect(log).toContain(`kill ${NAME}`);
      // The removal after the client closed has finished before the result. (The earlier,
      // fire-and-forget removal may still be starting under load, so it isn't counted.)
      expect(log).toContain(`rm ${NAME}`);
    },
    20_000,
  );

  it('accepts a failed rm when Docker confirms the container is gone', async () => {
    const { result, calls } = runWithFake('fail', 'gone');
    expect(await result).toMatchObject({ timedOut: true });
    expect(await calls()).toContain(`ps name=^${NAME}$`);
  }, 20_000);

  it.each(['stuck', 'hang'] as const)(
    'reports a cleanup failure when the container may still be running (rm %s)',
    async (removal) => {
      const budget = removal === 'hang' ? 1000 : 5000;
      await expect(runWithFake('fail', removal, budget).result).rejects.toThrow(
        withCode('SANDBOX_CLEANUP_FAILED'),
      );
    },
    20_000,
  );
});
