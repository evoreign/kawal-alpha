import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { checkConformance } from '@kawal/adapter-sdk';
import { isKawalError } from '@kawal/core';

import { launchProcessAdapter } from '../src/process-adapter.ts';
import type { ProcessAdapter } from '../src/process-adapter.ts';

const STUB = path.resolve(import.meta.dirname, 'bin/stub-adapter.ts');
const open: ProcessAdapter[] = [];

async function launch(mode = 'ok', requestTimeoutMs = 5000): Promise<ProcessAdapter> {
  const adapter = await launchProcessAdapter({
    command: process.execPath,
    args: [STUB, mode],
    requestTimeoutMs,
    shutdownTimeoutMs: 2000,
  });
  open.push(adapter);
  return adapter;
}

const withCode = (code: string): Error =>
  expect.toSatisfy((error: unknown) => isKawalError(error, code)) as Error;

afterEach(async () => {
  await Promise.all(open.splice(0).map((adapter) => adapter.close()));
});

describe('FR-LANG-06: an out-of-process adapter round-trips through the protocol', () => {
  it('completes the handshake and reports identity and coverage', async () => {
    const adapter = await launch();
    expect([adapter.id, adapter.version, adapter.protocolVersion]).toEqual([
      'stub',
      '0.0.0',
      '1.0',
    ]);
    expect(adapter.coverage()).toEqual({ providers: ['normalizer'] });
  });

  it('passes the conformance kit like an in-process adapter', async () => {
    const adapter = await launch();
    const issues = await checkConformance(adapter, {
      files: ['b.stub', 'a.stub', 'src/app.ts'],
      expectedFiles: ['a.stub', 'b.stub'],
      samples: [
        {
          path: 'a.stub',
          source: 'first\n  second   line\nthird\n',
          range: { startLine: 2, endLine: 2 },
          changedSource: 'first\n  second changed line\nthird\n',
        },
      ],
    });
    expect(issues).toEqual([]);
  });

  it('turns an adapter error response into a rejected request', async () => {
    const adapter = await launch();
    await expect(
      adapter.normalizeSlice({ path: 'a.stub', source: 'x', range: { startLine: 5, endLine: 5 } }),
    ).rejects.toThrow(withCode('ADAPTER_REQUEST_FAILED'));
    // The connection stays usable afterwards.
    expect((await adapter.detect({ files: ['a.stub'] })).files).toEqual(['a.stub']);
  });

  it('shuts the process down cleanly and refuses requests afterwards', async () => {
    const adapter = await launch();
    await adapter.close();
    await expect(adapter.detect({ files: [] })).rejects.toThrow(withCode('ADAPTER_EXITED'));
  });
});

describe('FR-LANG-06: the host survives misbehaving adapters', () => {
  it.each([
    ['exits mid-request', 'crash', 'ADAPTER_EXITED'],
    ['sends malformed JSON', 'garbage', 'ADAPTER_PROTOCOL_ERROR'],
    ['claims a file outside the snapshot', 'foreign', 'ADAPTER_PROTOCOL_ERROR'],
    ['answers with the wrong result shape', 'wrong-shape', 'ADAPTER_PROTOCOL_ERROR'],
  ])('rejects when the adapter %s', async (_label, mode, code) => {
    const adapter = await launch(mode);
    await expect(adapter.detect({ files: ['a.stub'] })).rejects.toThrow(withCode(code));
  });

  it('reports the exit code and stderr of an adapter that crashes', async () => {
    const adapter = await launch('crash');
    await expect(adapter.detect({ files: ['a.stub'] })).rejects.toThrow(
      /exited with code 3\. stderr: stub: crashing on purpose/,
    );
  });

  it('times out an adapter that never answers', async () => {
    // The limit also covers the stub's start and initialize, which can take a while on a busy
    // machine (the suite runs Docker scans alongside), so it isn't cut close.
    const adapter = await launch('hang', 2000);
    await expect(adapter.detect({ files: ['a.stub'] })).rejects.toThrow(
      withCode('ADAPTER_TIMEOUT'),
    );
  });

  it('refuses an adapter with an incompatible protocol version', async () => {
    await expect(launch('old-protocol')).rejects.toThrow(withCode('ADAPTER_PROTOCOL_ERROR'));
  });

  it('reports a command that cannot start', async () => {
    await expect(
      launchProcessAdapter({ command: path.join(STUB, 'does-not-exist') }),
    ).rejects.toThrow(withCode('ADAPTER_LAUNCH_FAILED'));
  });
});

describe('SEC: adapters get only the environment they are given', () => {
  it('inherits nothing from the host process', async () => {
    const adapter = await launchProcessAdapter({
      command: process.execPath,
      args: [STUB, 'env'],
      env: { KAWAL_ONLY: '1' },
    });
    open.push(adapter);
    const seen = await adapter.normalizeSlice({
      path: 'a.stub',
      source: 'x',
      range: { startLine: 1, endLine: 1 },
    });
    // On Windows, libuv always adds the variables a process needs to start (SYSTEMROOT, PATH, ...).
    // Nothing else from the host may appear; on Linux the list is exactly ['KAWAL_ONLY'].
    const windowsRequired = new Set(
      'HOMEDRIVE HOMEPATH LOGONSERVER PATH SYSTEMDRIVE SYSTEMROOT TEMP USERDOMAIN USERNAME USERPROFILE WINDIR'.split(
        ' ',
      ),
    );
    const names = JSON.parse(seen) as string[];
    expect(names).toContain('KAWAL_ONLY');
    expect(
      names.filter(
        (name) =>
          name !== 'KAWAL_ONLY' &&
          !(process.platform === 'win32' && windowsRequired.has(name.toUpperCase())),
      ),
    ).toEqual([]);
  });
});
