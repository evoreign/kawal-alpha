import { describe, expect, it } from 'vitest';

import { KawalError } from '@kawal/core';

import { runTool } from './tool.ts';

/** Runs a Node.js one-liner as the tool. */
const node = (script: string, extra: { timeoutMs?: number; env?: Record<string, string> } = {}) =>
  runTool({
    binary: process.execPath,
    args: ['-e', script],
    timeoutMs: extra.timeoutMs ?? 10_000,
    ...(extra.env === undefined ? {} : { env: extra.env }),
    name: 'fake-tool',
    fail: (message, cause) => new KawalError('TEST_TOOL_FAILED', message, { cause }),
  });

const failsWith = (text: RegExp) =>
  expect.toSatisfy(
    (error: unknown) => error instanceof KawalError && text.test(error.message),
  ) as Error;

// On Windows, libuv always adds the variables a process needs to start (SYSTEMROOT, PATH, ...).
const WINDOWS_REQUIRED = new Set(
  'HOMEDRIVE HOMEPATH LOGONSERVER PATH SYSTEMDRIVE SYSTEMROOT TEMP USERDOMAIN USERNAME USERPROFILE WINDIR'.split(
    ' ',
  ),
);

describe('SEC-02: tools run without a shell and with only the environment given', () => {
  it('returns the start of the output', async () => {
    expect(await node("process.stdout.write('x'.repeat(5000))")).toBe('x'.repeat(2000));
  });

  it('passes only the given environment', async () => {
    const names = JSON.parse(
      await node('process.stdout.write(JSON.stringify(Object.keys(process.env)))', {
        env: { KAWAL_ONLY: '1' },
      }),
    ) as string[];
    expect(names.filter((name) => !WINDOWS_REQUIRED.has(name.toUpperCase()))).toEqual([
      'KAWAL_ONLY',
    ]);
  });

  it('fails on an error exit without quoting the error output', async () => {
    const run = node("process.stderr.write('kawal-test-tool-output'); process.exit(3)");
    await expect(run).rejects.toThrow(failsWith(/^fake-tool exited with code 3\.$/));
  });

  it('kills a tool that runs past its time limit', async () => {
    await expect(node('setTimeout(() => {}, 60000)', { timeoutMs: 300 })).rejects.toThrow(
      failsWith(/^fake-tool ran past 0\.3 s\.$/),
    );
  });

  it('gives up at the time limit even when a process the tool started keeps its output open', async () => {
    // The tool starts a child that inherits its output and outlives it (it exits after 8 s).
    const script =
      "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit' }); setTimeout(() => {}, 60000)";
    const started = performance.now();
    await expect(node(script, { timeoutMs: 500 })).rejects.toThrow(
      failsWith(/^fake-tool ran past 0\.5 s\.$/),
    );
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('fails when the tool cannot be started', async () => {
    await expect(
      runTool({
        binary: `${process.execPath}-does-not-exist`,
        args: [],
        timeoutMs: 1000,
        name: 'fake-tool',
        fail: (message) => new KawalError('TEST_TOOL_FAILED', message),
      }),
    ).rejects.toThrow(failsWith(/^Could not start fake-tool/));
  });
});
