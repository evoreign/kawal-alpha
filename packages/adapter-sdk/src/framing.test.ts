import { describe, expect, it, vi } from 'vitest';

import { isKawalError } from '@kawal/core';

import { encodeMessage, MessageDecoder } from './framing.ts';

const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const withCode = (code: string): Error =>
  expect.toSatisfy((error: unknown) => isKawalError(error, code)) as Error;

describe('FR-LANG-06: Content-Length framing', () => {
  it('round-trips messages, including multi-byte text', () => {
    const decoder = new MessageDecoder();
    const message = { jsonrpc: '2.0', id: 1, result: { normalized: 'café ✓' } };
    expect(decoder.push(encodeMessage(message))).toEqual([message]);
  });

  it('reassembles messages split across chunks and splits joined ones', () => {
    const decoder = new MessageDecoder();
    const all = Buffer.concat([encodeMessage({ a: 1 }), encodeMessage({ b: 2 })]);
    const received = [];
    for (let i = 0; i < all.length; i += 3) {
      received.push(...decoder.push(all.subarray(i, i + 3)));
    }
    expect(received).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('accepts other headers and any header-name case', () => {
    const body = '{"x":1}';
    const frame = `content-type: application/json\r\nCONTENT-LENGTH: ${String(body.length)}\r\n\r\n${body}`;
    expect(new MessageDecoder().push(bytes(frame))).toEqual([{ x: 1 }]);
  });

  it.each([
    ['a missing Content-Length', 'Content-Type: x\r\n\r\n{}'],
    ['a non-numeric Content-Length', 'Content-Length: ten\r\n\r\n{}'],
    ['two Content-Length headers', 'Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}'],
    ['a malformed header line', 'garbage\r\n\r\n{}'],
    ['a body that is not JSON', 'Content-Length: 5\r\n\r\n{nope'],
    ['a header that never ends', 'X'.repeat(2000)],
  ])('rejects %s', (_label, frame) => {
    expect(() => new MessageDecoder().push(bytes(frame))).toThrow(
      withCode('ADAPTER_PROTOCOL_ERROR'),
    );
  });

  it('joins a large body once, not once per chunk', () => {
    const frame = Buffer.from(encodeMessage({ data: 'x'.repeat(100_000) }));
    const decoder = new MessageDecoder();
    const concat = vi.spyOn(Buffer, 'concat');
    const received = [];
    try {
      for (let i = 0; i < frame.length; i += 1000) {
        received.push(...decoder.push(frame.subarray(i, i + 1000)));
      }
      // One join to read the header, one to complete the frame.
      expect(concat.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      concat.mockRestore();
    }
    expect(received).toEqual([{ data: 'x'.repeat(100_000) }]);
  });

  it('rejects a message larger than the limit before buffering it', () => {
    expect(() => new MessageDecoder(10).push(bytes('Content-Length: 11\r\n\r\n'))).toThrow(
      withCode('ADAPTER_PROTOCOL_ERROR'),
    );
  });
});
