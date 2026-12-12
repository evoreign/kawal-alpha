import { validateAdapterMessage } from '@kawal/core';
import type { AdapterMessage, ErrorResponse, RequestId, SuccessResponse } from '@kawal/core';

import { isProtocolCompatible, PROTOCOL_VERSION } from './adapter.ts';
import type { LanguageAdapter } from './adapter.ts';
import { encodeMessage, MessageDecoder } from './framing.ts';

/** JSON-RPC error codes used by the adapter protocol. */
export const RPC_ERROR = {
  parseError: -32700,
  invalidRequest: -32600,
  /** The adapter's own method failed, e.g. an unsupported file or an invalid range. */
  requestFailed: -32000,
  incompatibleProtocol: -32001,
  notInitialized: -32002,
} as const;

/** Byte streams of a stdio connection: requests in, responses out. */
export interface MessageIo {
  readonly input: AsyncIterable<Uint8Array>;
  write(bytes: Uint8Array): void;
}

/**
 * Serves `adapter` over the adapter protocol until `shutdown` or the end of input, so an adapter
 * written in TypeScript can also run out of process (ARCHITECTURE §7.3). Requests are answered
 * one at a time, in order. An unreadable stream gets one parse-error response, then serving stops.
 */
export async function serveAdapter(adapter: LanguageAdapter, io: MessageIo): Promise<void> {
  const decoder = new MessageDecoder();
  const send = (message: SuccessResponse | ErrorResponse): void => {
    io.write(encodeMessage(message));
  };
  const fail = (id: RequestId | null, code: number, message: string): void => {
    send({ jsonrpc: '2.0', id, error: { code, message } });
  };
  let initialized = false;

  for await (const chunk of io.input) {
    let messages: unknown[];
    try {
      messages = decoder.push(chunk);
    } catch (error) {
      fail(null, RPC_ERROR.parseError, describe(error));
      return;
    }
    for (const raw of messages) {
      const checked = validateAdapterMessage(raw);
      if (!checked.ok || !('method' in checked.value)) {
        fail(idOf(raw), RPC_ERROR.invalidRequest, 'not a valid adapter-protocol request.');
        continue;
      }
      const request = checked.value;
      if (request.method === 'shutdown') {
        send({ jsonrpc: '2.0', id: request.id, result: null });
        return;
      }
      if (request.method !== 'initialize' && !initialized) {
        fail(request.id, RPC_ERROR.notInitialized, 'initialize must come first.');
        continue;
      }
      if (
        request.method === 'initialize' &&
        !isProtocolCompatible(request.params.protocolVersion, PROTOCOL_VERSION)
      ) {
        fail(
          request.id,
          RPC_ERROR.incompatibleProtocol,
          `protocol ${request.params.protocolVersion} is not compatible with ${PROTOCOL_VERSION}.`,
        );
        continue;
      }
      try {
        send({ jsonrpc: '2.0', id: request.id, result: await answer(adapter, request) });
        initialized ||= request.method === 'initialize';
      } catch (error) {
        fail(request.id, RPC_ERROR.requestFailed, describe(error));
      }
    }
  }
}

async function answer(
  adapter: LanguageAdapter,
  request: Exclude<AdapterMessage, SuccessResponse | ErrorResponse>,
): Promise<SuccessResponse['result']> {
  switch (request.method) {
    case 'initialize':
      return {
        id: adapter.id,
        version: adapter.version,
        protocolVersion: adapter.protocolVersion,
        coverage: adapter.coverage(),
      };
    case 'detect':
      return adapter.detect({ files: request.params.files });
    case 'normalizeSlice':
      return { normalized: await adapter.normalizeSlice(request.params) };
    case 'shutdown':
      return null;
  }
}

function idOf(raw: unknown): RequestId | null {
  if (typeof raw !== 'object' || raw === null || !('id' in raw)) {
    return null;
  }
  const { id } = raw;
  return typeof id === 'string' || (typeof id === 'number' && Number.isInteger(id) && id >= 0)
    ? id
    : null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
