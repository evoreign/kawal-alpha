import { describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { containerNameFilter, dockerRunArgs } from './docker.ts';
import { checkSpec, DEFAULT_LIMITS } from './runtime.ts';
import type { SandboxSpec } from './runtime.ts';

const IMAGE = `node@sha256:${'a'.repeat(64)}`;
const spec: SandboxSpec = {
  name: 'kawal-analyze-1',
  image: IMAGE,
  command: ['node', '/snapshot/run.mjs', '--flag'],
  snapshotDir: '/tmp/snap',
  scratchDir: '/tmp/scratch',
  env: { B: '2', A: '1' },
  network: { kind: 'none' },
};
const withCode = (code: string): Error =>
  expect.toSatisfy((error: unknown) => isKawalError(error, code)) as Error;

describe('SEC-02: the hardened-Docker sandbox flags', () => {
  const args = dockerRunArgs(spec, DEFAULT_LIMITS);

  it.each([
    '--rm',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user=65534:65534',
    '--pull=never',
    '--memory=2048m',
    '--memory-swap=2048m',
    '--pids-limit=256',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=256m',
  ])('sets %s', (flag) => {
    expect(args).toContain(flag);
  });

  it('never grants privileges, host namespaces, or devices', () => {
    for (const flag of args) {
      expect(flag).not.toMatch(
        /--privileged|--cap-add|--network=host|--pid=host|--device|seccomp=unconfined/,
      );
    }
  });

  it('mounts /data read-only when given', () => {
    expect(dockerRunArgs({ ...spec, dataDir: '/var/kawal/advisories' }, DEFAULT_LIMITS)).toContain(
      'type=bind,source=/var/kawal/advisories,target=/data,readonly',
    );
  });

  it('mounts the snapshot read-only and only scratch writable', () => {
    expect(args).toContain('type=bind,source=/tmp/snap,target=/snapshot,readonly');
    expect(args).toContain('type=bind,source=/tmp/scratch,target=/scratch');
    expect(args.filter((a) => a.startsWith('type=bind') && !a.endsWith(',readonly'))).toEqual([
      'type=bind,source=/tmp/scratch,target=/scratch',
    ]);
  });

  it('passes only the given environment, sorted, and runs the command without a shell', () => {
    expect(args.slice(args.indexOf('--env'), args.indexOf('--entrypoint'))).toEqual([
      '--env',
      'A=1',
      '--env',
      'B=2',
    ]);
    expect(args.slice(-4)).toEqual(['node', IMAGE, '/snapshot/run.mjs', '--flag']);
  });
});

describe('NFR-08: cleanup finds exactly the sandbox container', () => {
  it('escapes "." so job.a matches itself and not jobXa', () => {
    const filter = containerNameFilter('job.a');
    expect(filter).toBe('name=^job\\.a$');
    const pattern = new RegExp(filter.slice('name='.length));
    expect(pattern.test('job.a')).toBe(true);
    expect(pattern.test('jobXa')).toBe(false);
  });
});

describe('SEC-02: sandbox specs are checked before use', () => {
  it.each<[string, Partial<SandboxSpec>]>([
    ['an image without a digest', { image: 'node:24-alpine' }],
    ['a relative snapshot path', { snapshotDir: 'snap' }],
    ['a relative data path', { dataDir: 'data' }],
    ['a path with a comma (mount option injection)', { scratchDir: '/tmp/x,readonly=false' }],
    ['an empty command', { command: [] }],
    ['a bad name', { name: '-rm' }],
    ['a bad env name', { env: { 'A=B': '1' } }],
    ['a zero limit', { limits: { memoryMb: 0 } }],
  ])('rejects %s', (_label, change) => {
    expect(() => checkSpec({ ...spec, ...change })).toThrow(withCode('SANDBOX_SPEC_INVALID'));
  });

  it.each([
    ['root', { uid: 0, gid: 0 }],
    ['the root group', { uid: 1000, gid: 0 }],
    ['a negative ID', { uid: -1, gid: 1000 }],
  ])('refuses to run as %s', (_label, user) => {
    expect(() => checkSpec({ ...spec, user })).toThrow(withCode('SANDBOX_SPEC_INVALID'));
  });

  it('runs as nobody by default, or as the given unprivileged user', () => {
    expect(dockerRunArgs(spec, DEFAULT_LIMITS)).toContain('--user=65534:65534');
    expect(dockerRunArgs({ ...spec, user: { uid: 1000, gid: 1000 } }, DEFAULT_LIMITS)).toContain(
      '--user=1000:1000',
    );
  });

  it('accepts a local image ID, which is pinned by content too', () => {
    expect(checkSpec({ ...spec, image: `sha256:${'b'.repeat(64)}` })).toEqual(DEFAULT_LIMITS);
    expect(() => checkSpec({ ...spec, image: 'sha256:short' })).toThrow(
      withCode('SANDBOX_SPEC_INVALID'),
    );
  });

  it('accepts Windows host paths', () => {
    expect(checkSpec({ ...spec, snapshotDir: 'C:\\work\\snap' })).toEqual(DEFAULT_LIMITS);
  });
});
