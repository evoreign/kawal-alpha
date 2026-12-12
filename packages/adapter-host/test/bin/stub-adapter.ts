// A stub out-of-process adapter for `.stub` files, written only from the protocol description
// (ARCHITECTURE §7.3): it imports nothing from Kawal, as an adapter in another language wouldn't.
// Run: node stub-adapter.ts [mode]. Modes other than "ok" misbehave on purpose so tests can check
// that the host survives them.
const mode = process.argv[2] ?? 'ok';

type Json = null | boolean | number | string | Json[] | JsonObject;
interface JsonObject {
  [key: string]: Json;
}
interface Message {
  id?: Json;
  method?: string;
  params?: JsonObject;
}

function send(message: Json): void {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  process.stdout.write(`Content-Length: ${String(body.length)}\r\n\r\n`);
  process.stdout.write(body);
}

function normalize(source: string, startLine: number, endLine: number): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  if (startLine < 1 || endLine < startLine || endLine > lines.length) {
    throw new RangeError(`Invalid line range ${String(startLine)}-${String(endLine)}`);
  }
  return lines
    .slice(startLine - 1, endLine)
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter((line) => line.length > 0)
    .join('\n');
}

function handle(message: Message): void {
  const { id = null, method, params = {} } = message;
  switch (method ?? '') {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id,
        result: {
          id: 'stub',
          version: '0.0.0',
          protocolVersion: mode === 'old-protocol' ? '0.9' : '1.0',
          coverage: { providers: ['normalizer'] },
        },
      });
      return;
    case 'detect': {
      if (mode === 'crash') {
        process.stderr.write('stub: crashing on purpose\n');
        process.exit(3);
      }
      if (mode === 'hang') {
        return;
      }
      if (mode === 'garbage') {
        process.stdout.write('Content-Length: 5\r\n\r\n{nope');
        return;
      }
      const files = Array.isArray(params.files) ? params.files : [];
      const owned = files.filter((f): f is string => typeof f === 'string' && f.endsWith('.stub'));
      if (mode === 'foreign') {
        owned.push('../outside.stub');
      }
      if (mode === 'wrong-shape') {
        send({ jsonrpc: '2.0', id, result: { normalized: 'not a detection' } });
        return;
      }
      send({ jsonrpc: '2.0', id, result: { files: owned.sort(), ecosystems: [] } });
      return;
    }
    case 'normalizeSlice': {
      const range = params.range as { startLine: number; endLine: number };
      if (mode === 'env') {
        // Reports the environment variables the adapter can see.
        send({
          jsonrpc: '2.0',
          id,
          result: { normalized: JSON.stringify(Object.keys(process.env).sort()) },
        });
        return;
      }
      try {
        const normalized = normalize(
          typeof params.source === 'string' ? params.source : '',
          range.startLine,
          range.endLine,
        );
        send({ jsonrpc: '2.0', id, result: { normalized } });
      } catch (error) {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(error) } });
      }
      return;
    }
    case 'shutdown':
      send({ jsonrpc: '2.0', id, result: null });
      process.exit(0);
      return;
    default:
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
}

let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) {
      return;
    }
    const match = /Content-Length: *([0-9]+)/i.exec(buffer.subarray(0, headerEnd).toString());
    const length = Number(match?.[1] ?? 0);
    const start = headerEnd + 4;
    if (buffer.length < start + length) {
      return;
    }
    const body = buffer.subarray(start, start + length).toString('utf8');
    buffer = buffer.subarray(start + length);
    handle(JSON.parse(body) as Message);
  }
});
