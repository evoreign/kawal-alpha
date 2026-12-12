import { KawalError } from '@kawal/core';

/** Largest message body accepted by default. Call graphs travel by file path, not inline. */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const MAX_HEADER_BYTES = 1024;
const HEADER_END = Buffer.from('\r\n\r\n', 'ascii');

/**
 * Frames one JSON-RPC message the way LSP does (ARCHITECTURE §7.3):
 * `Content-Length: <bytes>\r\n\r\n<UTF-8 JSON>`.
 */
export function encodeMessage(message: unknown): Uint8Array {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${String(body.length)}\r\n\r\n`), body]);
}

/**
 * Splits a byte stream into framed JSON messages. The other side is untrusted: oversized or
 * malformed frames throw `ADAPTER_PROTOCOL_ERROR`, after which the stream can't be resynchronized
 * and the connection must be closed.
 */
export class MessageDecoder {
  readonly #maxBytes: number;
  // Received bytes not yet consumed, kept as chunks so a large body is copied once, not per chunk.
  #chunks: Buffer[] = [];
  #length = 0;
  // Once the current frame's header is parsed: where its body starts and where the frame ends.
  #frame: { readonly bodyStart: number; readonly end: number } | undefined;

  constructor(maxBytes = MAX_MESSAGE_BYTES) {
    this.#maxBytes = maxBytes;
  }

  /** Adds bytes and returns every message they complete, parsed but not yet validated. */
  push(chunk: Uint8Array): unknown[] {
    this.#chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    this.#length += chunk.byteLength;
    const messages: unknown[] = [];
    for (;;) {
      if (this.#frame === undefined) {
        // Without a header end, at most MAX_HEADER_BYTES are buffered, so this copy stays small.
        const buffer = this.#flatten();
        const headerEnd = buffer.indexOf(HEADER_END);
        if (headerEnd === -1) {
          if (buffer.length > MAX_HEADER_BYTES) {
            throw protocolError('header is too long or never ends.');
          }
          return messages;
        }
        const length = contentLength(buffer.subarray(0, headerEnd).toString('latin1'));
        if (length > this.#maxBytes) {
          throw protocolError(
            `message of ${String(length)} bytes exceeds ${String(this.#maxBytes)}.`,
          );
        }
        const bodyStart = headerEnd + HEADER_END.length;
        this.#frame = { bodyStart, end: bodyStart + length };
      }
      if (this.#length < this.#frame.end) {
        return messages;
      }
      const buffer = this.#flatten();
      const body = buffer.subarray(this.#frame.bodyStart, this.#frame.end).toString('utf8');
      const rest = buffer.subarray(this.#frame.end);
      this.#chunks = rest.length > 0 ? [rest] : [];
      this.#length = rest.length;
      this.#frame = undefined;
      try {
        messages.push(JSON.parse(body));
      } catch {
        throw protocolError('message body is not valid JSON.');
      }
    }
  }

  /** Joins the buffered chunks into one buffer (a no-op when there is at most one). */
  #flatten(): Buffer {
    if (this.#chunks.length > 1) {
      this.#chunks = [Buffer.concat(this.#chunks, this.#length)];
    }
    return this.#chunks[0] ?? Buffer.alloc(0);
  }
}

function contentLength(header: string): number {
  let length: number | undefined;
  for (const line of header.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) {
      throw protocolError(`malformed header line "${line.slice(0, 80)}".`);
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name !== 'content-length') {
      continue;
    }
    if (length !== undefined || !/^[0-9]{1,10}$/.test(value)) {
      throw protocolError('Content-Length is missing a valid single value.');
    }
    length = Number(value);
  }
  if (length === undefined) {
    throw protocolError('Content-Length header is missing.');
  }
  return length;
}

function protocolError(message: string): KawalError {
  return new KawalError('ADAPTER_PROTOCOL_ERROR', `Adapter protocol: ${message}`);
}
