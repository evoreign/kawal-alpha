import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';
import { buildReviewInput } from '@kawal/review-input';

import { ensureVmImage, scanInVm, vmFetchScript, vmImageName } from './vm.ts';
import type { DisposableVm, VmImageInputs, VmProvider, VmRemote } from './vm.ts';
import { tarStream } from './vm-inputs.ts';

const RESULT = readFileSync(
  path.resolve(
    import.meta.dirname,
    '../../../schemas/examples/scan-result/valid-with-finding.json',
  ),
  'utf8',
);
const BASE = 'b'.repeat(40);

async function collect(data: () => AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of data()) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A scripted VM provider that records every call. */
function fakeProvider(options: {
  checkpoints?: { id: string; name: string }[];
  exec?: (command: string) => {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
  };
  execThrows?: boolean;
  result?: string;
  /** Content by file for `read`; a file listed here with undefined is unreadable. */
  reads?: Record<string, string | undefined>;
}) {
  const calls: string[] = [];
  const files = new Map<string, string>();
  const provider: VmProvider = {
    create: (from) => {
      calls.push(`create ${from ?? 'plain'}`);
      const vm: DisposableVm = {
        exec: (command, timeoutSec) => {
          calls.push(`exec ${String(timeoutSec)}s`);
          files.set('command', command);
          if (options.execThrows === true) {
            return Promise.reject(new Error('connection dropped'));
          }
          return Promise.resolve(
            options.exec?.(command) ?? {
              exitCode: 0,
              stdout: 'kawal-vm-ready\nkawal-exit=0\n',
              stderr: 'kawal: gate passed.\n',
              timedOut: false,
            },
          );
        },
        write: async (file, data) => {
          calls.push(`write ${file}`);
          files.set(file, await collect(data));
        },
        read: (file) => {
          calls.push(`read ${file}`);
          if (options.reads !== undefined && file in options.reads) {
            const content = options.reads[file];
            return content === undefined
              ? Promise.reject(new Error('no such file'))
              : Promise.resolve(content);
          }
          return Promise.resolve(options.result ?? RESULT);
        },
        checkpoint: (name) => {
          calls.push(`checkpoint ${name}`);
          return Promise.resolve();
        },
        destroy: () => {
          calls.push('destroy');
          return Promise.resolve();
        },
      };
      return Promise.resolve(vm);
    },
    checkpoints: () => Promise.resolve(options.checkpoints ?? []),
    deleteCheckpoint: (id) => {
      calls.push(`delete ${id}`);
      return Promise.resolve();
    },
  };
  return { provider, calls, files };
}

const text = (value: string) => () =>
  (async function* () {
    await Promise.resolve();
    yield Buffer.from(value);
  })();

const inputs = (overrides: Partial<VmImageInputs> = {}): VmImageInputs => ({
  codeId: 'abc123',
  snapshotId: 'f'.repeat(64),
  setupScript: 'echo setup',
  bundle: text('bundle-bytes'),
  advisories: text('advisory-bytes'),
  ...overrides,
});

describe("ADR-013: Kawal's prepared VM image", () => {
  it('is named after the code, the advisory data, and the setup script', () => {
    const name = vmImageName(inputs());
    expect(name).toMatch(/^kawal-[0-9a-f]{24}$/);
    expect(vmImageName(inputs())).toBe(name);
    expect(vmImageName(inputs({ snapshotId: '' }))).not.toBe(name);
    expect(vmImageName(inputs({ codeId: 'def456' }))).not.toBe(name);
    expect(vmImageName(inputs({ setupScript: 'echo other' }))).not.toBe(name);
  });

  it('builds it once from the plain image, saves it, and deletes older Kawal images only', async () => {
    const { provider, calls, files } = fakeProvider({
      checkpoints: [
        { id: 'c1', name: 'kawal-000000000000000000000000' },
        { id: 'c2', name: 'someone-elses' },
      ],
    });
    const name = await ensureVmImage(provider, inputs(), () => undefined);
    expect(calls).toEqual([
      'create plain',
      'write /tmp/kawal-bundle.tgz',
      'write /tmp/kawal-advisories.tgz',
      'write /tmp/kawal-setup.sh',
      'exec 1200s',
      `checkpoint ${name}`,
      'destroy',
      'delete c1',
    ]);
    expect([files.get('/tmp/kawal-bundle.tgz'), files.get('/tmp/kawal-setup.sh')]).toEqual([
      'bundle-bytes',
      'echo setup',
    ]);
  });

  it('reuses the image when it exists', async () => {
    const name = vmImageName(inputs());
    const { provider, calls } = fakeProvider({ checkpoints: [{ id: 'c1', name }] });
    expect(await ensureVmImage(provider, inputs(), () => undefined)).toBe(name);
    expect(calls).toEqual([]);
  });

  it('saves nothing, keeps older images, and destroys the VM when setup fails', async () => {
    const { provider, calls } = fakeProvider({
      checkpoints: [{ id: 'c1', name: 'kawal-000000000000000000000000' }],
      exec: () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'sha256sum: WARNING: 1 computed checksum did NOT match',
        timedOut: false,
      }),
    });
    const error = await ensureVmImage(provider, inputs(), () => undefined).catch((e: unknown) => e);
    expect(isKawalError(error, 'VM_SETUP_FAILED')).toBe(true);
    expect((error as Error).message).toContain('checksum did NOT match');
    expect(calls.filter((c) => c.startsWith('checkpoint') || c.startsWith('delete'))).toEqual([]);
    expect(calls.at(-1)).toBe('destroy');
  });
});

describe('ADR-013: a scan in a fresh VM', () => {
  const scan = (provider: VmProvider, log: (line: string) => void = () => undefined) =>
    scanInVm(
      provider,
      {
        image: 'kawal-img',
        checkout: text('repo-bytes'),
        baseSha: BASE,
        ignored: ['a'.repeat(64)],
      },
      log,
    );

  it('boots from the image, uploads only the checkout and ignore list, and always destroys the VM', async () => {
    const { provider, calls, files } = fakeProvider({
      exec: () => ({
        exitCode: 0,
        stdout: 'kawal-exit=4\n',
        stderr: 'kawal: gate failed: 1 block.\n',
        timedOut: false,
      }),
    });
    const lines: string[] = [];
    const outcome = await scan(provider, (line) => lines.push(line));
    expect(calls).toEqual([
      'create kawal-img',
      'write /work/repo.tgz',
      'write /work/ignored.json',
      'exec 1800s',
      'read /work/result.json',
      'destroy',
    ]);
    expect(files.get('/work/ignored.json')).toBe(JSON.stringify(['a'.repeat(64)]));
    expect(files.get('command')).toContain(
      `scan /work/repo --base ${BASE} --ignored /work/ignored.json`,
    );
    expect(files.get('command')).toContain('--disposable-vm');
    expect(outcome.blocked).toBe(true);
    expect(lines[0]).toMatch(
      /^vm: scan timings: create \d+ ms, upload \d+ ms, scan \d+ ms, download \d+ ms, destroy \d+ ms$/,
    );
  });

  it('destroys the VM when the connection drops, and reports a timeout as a failed scan', async () => {
    const dropped = fakeProvider({ execThrows: true });
    await expect(scan(dropped.provider)).rejects.toThrow('connection dropped');
    expect(dropped.calls.at(-1)).toBe('destroy');

    const slow = fakeProvider({
      exec: () => ({ exitCode: -1, stdout: '', stderr: '', timedOut: true }),
    });
    const error = await scan(slow.provider).catch((e: unknown) => e);
    expect(isKawalError(error, 'SCAN_FAILED')).toBe(true);
    expect((error as Error).message).toContain('timed out');
    expect(slow.calls.at(-1)).toBe('destroy');
  });

  it('refuses a malformed base commit before creating a VM', async () => {
    const { provider, calls } = fakeProvider({});
    await expect(
      scanInVm(
        provider,
        { image: 'i', checkout: text(''), baseSha: 'main; rm -rf /', ignored: [] },
        () => undefined,
      ),
    ).rejects.toThrow('malformed');
    expect(calls).toEqual([]);
  });
});

describe('uploads', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kawal-tar-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('streams a gzipped tar, and fails when tar fails', async () => {
    await writeFile(path.join(dir, 'a.txt'), 'hello');
    const chunks: Uint8Array[] = [];
    for await (const chunk of tarStream(dir, ['.'], { ...process.env } as Record<
      string,
      string
    >)()) {
      chunks.push(chunk);
    }
    const gzip = Buffer.concat(chunks);
    expect([gzip[0], gzip[1]]).toEqual([0x1f, 0x8b]);
    const failing = tarStream(path.join(dir, 'missing'), ['.'], { ...process.env } as Record<
      string,
      string
    >);
    await expect(collect(failing)).rejects.toThrow('tar failed');
  });
});

describe('a VM image that fails to build', () => {
  it('is not rebuilt by every scan: the next one fails fast with the same reason', async () => {
    const broken = fakeProvider({
      exec: () => ({ exitCode: 1, stdout: '', stderr: 'download failed', timedOut: false }),
    });
    const own = inputs({ codeId: 'fails-fast' });
    await expect(ensureVmImage(broken.provider, own, () => undefined)).rejects.toThrow(
      'download failed',
    );
    const creates = broken.calls.filter((c) => c.startsWith('create')).length;
    await expect(ensureVmImage(broken.provider, own, () => undefined)).rejects.toThrow(
      'download failed',
    );
    expect(broken.calls.filter((c) => c.startsWith('create')).length).toBe(creates);
  });
});

describe('FR-AI-04: a scan in a VM can hand back the model input next to its result', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1 +1 @@',
    '-export const a = 1;',
    '+export const a = 2;',
  ].join('\n');
  const input = buildReviewInput({
    diff,
    files: [{ path: 'src/a.ts', content: 'export const a = 2;\n' }],
  });
  const scan = (provider: VmProvider, reviewInput: boolean) =>
    scanInVm(
      provider,
      {
        image: 'kawal-img',
        checkout: text('repo-bytes'),
        baseSha: BASE,
        ignored: [],
        ...(reviewInput ? { reviewInput: true } : {}),
      },
      () => undefined,
    );

  it('asks the CLI for it and returns it validated, when the lane is on', async () => {
    const { provider, calls, files } = fakeProvider({
      reads: { '/work/review-input.json': JSON.stringify(input) },
    });
    const outcome = await scan(provider, true);
    expect(files.get('command')).toContain('--review-input /work/review-input.json');
    expect(calls).toContain('read /work/review-input.json');
    expect(outcome.reviewInput).toEqual(input);
  });

  it('neither asks for it nor reads it when the lane is off', async () => {
    const { provider, calls, files } = fakeProvider({});
    const outcome = await scan(provider, false);
    expect(files.get('command')).not.toContain('--review-input');
    expect(calls).not.toContain('read /work/review-input.json');
    expect(outcome.reviewInput).toBeUndefined();
  });

  it('keeps the scan result when the input is unreadable, invalid or has a hidden character', async () => {
    for (const content of [
      undefined,
      'not json',
      '{"chunks":"x"}',
      JSON.stringify(input).replace(
        'export const a = 2;',
        `export const a = 2;${String.fromCodePoint(0x202e)}`,
      ),
    ]) {
      const { provider } = fakeProvider({ reads: { '/work/review-input.json': content } });
      const outcome = await scan(provider, true);
      expect(outcome.result.findings.length).toBeGreaterThan(0);
      expect(outcome.reviewInput).toBeUndefined();
    }
  });
});

describe('SEC-26: the scan VM fetches the pull request itself', () => {
  const TOKEN = 'ghs_secretTokenValue123';
  const HEAD = 'c'.repeat(40);
  const remoteWith = (over: Partial<VmRemote> = {}) => {
    const minted: string[] = [];
    const revoked: string[] = [];
    const remote: VmRemote = {
      cloneUrl: 'https://github.com/acme/app.git',
      headSha: HEAD,
      baseSha: BASE,
      depth: 50,
      token: () => {
        minted.push(TOKEN);
        return Promise.resolve(TOKEN);
      },
      revoke: (token) => {
        revoked.push(token);
        return Promise.resolve();
      },
      ...over,
    };
    return { remote, minted, revoked };
  };
  const run = (provider: VmProvider, remote: VmRemote, lines: string[]): Promise<unknown> =>
    scanInVm(
      provider,
      { image: 'kawal-img', checkout: text('repo-bytes'), baseSha: BASE, ignored: [], remote },
      (line) => lines.push(line),
    );
  const scanOk = { exitCode: 0, stdout: 'kawal-exit=0\n', stderr: '', timedOut: false };

  it('fetches in the VM, skips the upload and the unpacking, and revokes the token', async () => {
    const commands: string[] = [];
    const { provider, calls, files } = fakeProvider({
      exec: (command) => {
        commands.push(command);
        return command.includes('kawal-fetched')
          ? { exitCode: 0, stdout: 'kawal-fetched\n', stderr: '', timedOut: false }
          : scanOk;
      },
    });
    const { remote, revoked } = remoteWith();
    const lines: string[] = [];
    await run(provider, remote, lines);
    expect(calls).not.toContain('write /work/repo.tgz');
    expect(calls).toContain('write /work/.fetch-token');
    expect(commands.at(-1)).not.toContain('tar -xzf /work/repo.tgz');
    expect(revoked).toEqual([TOKEN]);
    // The token reaches the VM only through its file, never through a command or a log line.
    for (const command of commands) {
      expect(command).not.toContain(TOKEN);
    }
    for (const line of lines) {
      expect(line).not.toContain(TOKEN);
    }
    expect(files.get('/work/.fetch-token')).toBe(TOKEN);
  });

  it('falls back to the upload when the fetch fails, without logging git output, and still revokes', async () => {
    const { provider, calls, files } = fakeProvider({
      exec: (command) =>
        command.includes('kawal-fetched')
          ? { exitCode: 128, stdout: '', stderr: `fatal: ${TOKEN} denied`, timedOut: false }
          : scanOk,
    });
    const { remote, revoked } = remoteWith();
    const lines: string[] = [];
    await run(provider, remote, lines);
    expect(calls).toContain('write /work/repo.tgz');
    expect(revoked).toEqual([TOKEN]);
    // A half-finished fetch leaves nothing behind for the upload to be unpacked over.
    expect(files.get('command')).toContain('rm -rf /work/repo\nmkdir -p /work/repo');
    expect(lines.join('\n')).toContain('fetch in the VM failed (exit 128)');
    expect(lines.join('\n')).not.toContain(TOKEN);
    expect(lines.join('\n')).not.toContain('github.com');
  });

  it('revokes the token even when the VM connection drops during the fetch', async () => {
    const { provider } = fakeProvider({ execThrows: true });
    const { remote, revoked } = remoteWith();
    await expect(run(provider, remote, [])).rejects.toThrow('connection dropped');
    expect(revoked).toEqual([TOKEN]);
  });

  it.each([
    ['a branch name for head', { headSha: 'main' }],
    ['a shell command in base', { baseSha: `${BASE}; curl evil` }],
    ['a fractional depth', { depth: 1.5 }],
    ['a zero depth', { depth: 0 }],
    ['a non-https URL', { cloneUrl: 'ssh://github.com/acme/app.git' }],
    ['a URL with a space', { cloneUrl: 'https://github.com/acme/app .git' }],
    ['a URL with credentials', { cloneUrl: 'https://u:p@github.com/acme/app.git' }],
  ])('refuses %s without minting a token, and uploads instead', async (_name, over) => {
    const { provider, calls } = fakeProvider({ exec: () => scanOk });
    const { remote, minted } = remoteWith(over);
    const lines: string[] = [];
    await run(provider, remote, lines);
    expect(minted).toEqual([]);
    expect(calls).not.toContain('write /work/.fetch-token');
    expect(calls).toContain('write /work/repo.tgz');
    expect(lines.join('\n')).toContain('unexpected fetch input');
  });

  it('deletes the token file before git runs and keeps git away from hooks, LFS, submodules and symlinks', () => {
    const script = vmFetchScript(remoteWith().remote);
    const lines = script.split('\n');
    const removed = lines.indexOf('rm -f /work/.fetch-token');
    const firstGit = lines.findIndex((line) => line.startsWith('git '));
    expect(removed).toBeGreaterThan(0);
    expect(removed).toBeLessThan(firstGit);
    expect(script).toContain('GIT_CONFIG_NOSYSTEM=1');
    expect(script).toContain('GIT_LFS_SKIP_SMUDGE=1');
    expect(script).toContain('--no-recurse-submodules');
    expect(script).toContain('core.symlinks=false');
    expect(script).toContain('--end-of-options');
    expect(script).toContain('unset t');
  });
});
