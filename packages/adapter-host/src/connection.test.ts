import { describe, expect, it } from 'vitest';

import { encodeMessage, PROTOCOL_VERSION, serveAdapter } from '@kawal/adapter-sdk';
import type { LanguageAdapter } from '@kawal/adapter-sdk';
import { isKawalError, whitespaceNormalizer } from '@kawal/core';

import { AdapterConnection } from './connection.ts';

/** A one-way in-memory byte pipe. */
function pipe(): {
  write: (bytes: Uint8Array) => void;
  end: () => void;
  input: AsyncIterable<Uint8Array>;
} {
  const queue: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  return {
    write: (bytes) => {
      queue.push(bytes);
      wake?.();
    },
    end: () => {
      ended = true;
      wake?.();
    },
    input: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const next = queue.shift();
          if (next !== undefined) {
            yield next;
          } else if (ended) {
            return;
          } else {
            await new Promise<void>((resolve) => (wake = resolve));
          }
        }
      },
    },
  };
}

const adapter: LanguageAdapter = {
  id: 'plain-text',
  version: '1.2.3',
  protocolVersion: PROTOCOL_VERSION,
  coverage: () => ({ providers: ['normalizer'] }),
  detect: ({ files }) =>
    Promise.resolve({ files: files.filter((f) => f.endsWith('.txt')).toSorted(), ecosystems: [] }),
  normalizeSlice: (input) =>
    Promise.resolve().then(() => whitespaceNormalizer.normalizeSlice(input)),
};

/** Host connection wired to `serveAdapter` in memory. */
function connect(served: LanguageAdapter = adapter) {
  const toAdapter = pipe();
  const toHost = pipe();
  const serving = serveAdapter(served, { input: toAdapter.input, write: toHost.write }).then(
    toHost.end,
  );
  const connection = new AdapterConnection({ input: toHost.input, write: toAdapter.write });
  return { connection, serving };
}

const withCode = (code: string): Error =>
  expect.toSatisfy((error: unknown) => isKawalError(error, code)) as Error;

describe('FR-LANG-06: serveAdapter and AdapterConnection speak the same protocol', () => {
  it('runs initialize, detect, normalizeSlice, and shutdown', async () => {
    const { connection, serving } = connect();
    expect(
      await connection.request('initialize', { protocolVersion: PROTOCOL_VERSION }, 1000),
    ).toEqual({
      id: 'plain-text',
      version: '1.2.3',
      protocolVersion: PROTOCOL_VERSION,
      coverage: { providers: ['normalizer'] },
    });
    expect(await connection.request('detect', { files: ['b.txt', 'a.txt', 'c.go'] }, 1000)).toEqual(
      { files: ['a.txt', 'b.txt'], ecosystems: [] },
    );
    expect(
      await connection.request(
        'normalizeSlice',
        { path: 'a.txt', source: 'a\n  b   c\n', range: { startLine: 2, endLine: 2 } },
        1000,
      ),
    ).toEqual({ normalized: 'b c' });
    expect(await connection.request('shutdown', undefined, 1000)).toBeNull();
    await serving;
  });

  it('refuses requests before initialize and incompatible protocol versions', async () => {
    const { connection } = connect();
    await expect(connection.request('detect', { files: [] }, 1000)).rejects.toThrow(
      withCode('ADAPTER_REQUEST_FAILED'),
    );
    await expect(
      connection.request('initialize', { protocolVersion: '9.0' }, 1000),
    ).rejects.toThrow(/not compatible/);
  });

  it('reports adapter failures as failed requests without dropping the connection', async () => {
    const { connection } = connect();
    await connection.request('initialize', { protocolVersion: PROTOCOL_VERSION }, 1000);
    await expect(
      connection.request(
        'normalizeSlice',
        { path: 'a.txt', source: 'x', range: { startLine: 3, endLine: 3 } },
        1000,
      ),
    ).rejects.toThrow(/Invalid line range/);
    expect(connection.closedReason).toBeUndefined();
  });
});

describe('FR-LANG-02: the host validates every message from the adapter', () => {
  /** A connection whose "adapter" sends whatever the test writes. */
  function rawConnection() {
    const toHost = pipe();
    const connection = new AdapterConnection({ input: toHost.input, write: () => undefined });
    return {
      connection,
      send: (message: unknown) => {
        toHost.write(encodeMessage(message));
      },
    };
  }

  it('fails a request whose result has the wrong shape, keeping the connection', async () => {
    const { connection, send } = rawConnection();
    const pending = connection.request('detect', { files: [] }, 1000);
    send({ jsonrpc: '2.0', id: 1, result: { normalized: 'wrong method' } });
    await expect(pending).rejects.toThrow(withCode('ADAPTER_PROTOCOL_ERROR'));
    expect(connection.closedReason).toBeUndefined();
  });

  it.each([
    ['a response to an unknown request', { jsonrpc: '2.0', id: 99, result: null }],
    ['a request from the adapter', { jsonrpc: '2.0', id: 1, method: 'shutdown' }],
    ['a schema-invalid message', { jsonrpc: '1.0', id: 1, result: null }],
  ])('closes the connection on %s', async (_label, message) => {
    const { connection, send } = rawConnection();
    const pending = connection.request('detect', { files: [] }, 1000);
    send(message);
    await expect(pending).rejects.toThrow(withCode('ADAPTER_PROTOCOL_ERROR'));
    expect(isKawalError(connection.closedReason, 'ADAPTER_PROTOCOL_ERROR')).toBe(true);
  });

  it('ignores a late answer to a request that timed out', async () => {
    const { connection, send } = rawConnection();
    await expect(connection.request('detect', { files: [] }, 10)).rejects.toThrow(
      withCode('ADAPTER_TIMEOUT'),
    );
    send({ jsonrpc: '2.0', id: 1, result: { files: [], ecosystems: [] } });
    const next = connection.request('detect', { files: [] }, 1000);
    send({ jsonrpc: '2.0', id: 2, result: { files: [], ecosystems: [] } });
    expect(await next).toEqual({ files: [], ecosystems: [] });
  });

  it('closes when the adapter ends its output', async () => {
    const toHost = pipe();
    const connection = new AdapterConnection({ input: toHost.input, write: () => undefined });
    const pending = connection.request('detect', { files: [] }, 1000);
    toHost.end();
    await expect(pending).rejects.toThrow(withCode('ADAPTER_EXITED'));
  });
});
