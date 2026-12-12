import { gzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { PACK_FORMAT, StructurePack } from './structure-pack.ts';

const key = (c: string) => c.repeat(64);
const text = (n: number) => `{"probes":[],"value":${String(n)}}`;

describe('FR-COST-01: the structure pack holds one repository’s per-file structure in one file', () => {
  it('round-trips entries through its bytes', async () => {
    const pack = StructurePack.empty();
    await pack.put(key('a'), text(1));
    await pack.put(key('b'), text(2));
    const bytes = (await pack.toBytes())!;
    const again = await StructurePack.parse(bytes);
    expect(again?.size).toBe(2);
    expect(await again?.get(key('a'))).toBe(text(1));
    expect(await again?.get(key('b'))).toBe(text(2));
    expect(await again?.get(key('c'))).toBeUndefined();
  });

  it('writes nothing when nothing was added, and the bytes are the same for the same content', async () => {
    const pack = StructurePack.empty();
    await pack.put(key('a'), text(1));
    const bytes = (await pack.toBytes())!;
    const read = (await StructurePack.parse(bytes))!;
    await read.get(key('a'));
    expect(read.changed).toBe(false);
    expect(await read.toBytes()).toBeUndefined();
    const other = StructurePack.empty();
    await other.put(key('a'), text(1));
    expect(Buffer.from((await other.toBytes())!).equals(Buffer.from(bytes))).toBe(true);
  });

  it('drops the entries used longest ago first when over the limit', async () => {
    let pack = StructurePack.empty();
    await pack.put(key('a'), text(1));
    await pack.put(key('b'), text(2));
    pack = (await StructurePack.parse((await pack.toBytes())!))!;
    // The next scan uses b and adds c; a was not used.
    await pack.get(key('b'));
    await pack.put(key('c'), text(3));
    const entry = Buffer.byteLength(text(1)) + 64 + 20;
    const bytes = (await pack.toBytes(64 + 2 * entry))!;
    const kept = (await StructurePack.parse(bytes))!;
    expect(kept.size).toBe(2);
    expect(await kept.get(key('a'))).toBeUndefined();
    expect(await kept.get(key('b'))).toBe(text(2));
    expect(await kept.get(key('c'))).toBe(text(3));
  });

  it('treats a damaged, truncated, wrong-format or oversized pack as unreadable', async () => {
    const pack = StructurePack.empty();
    await pack.put(key('a'), text(1));
    const bytes = Buffer.from((await pack.toBytes())!);
    expect(await StructurePack.parse(Buffer.from('plain text'))).toBeUndefined();
    expect(await StructurePack.parse(bytes.subarray(0, bytes.length - 8))).toBeUndefined();
    const wrong = gzipSync(`kawal-structure-pack ${String(PACK_FORMAT + 1)} 1\n`);
    expect(await StructurePack.parse(wrong)).toBeUndefined();
    expect(await StructurePack.parse(bytes, 10)).toBeUndefined();
    // Unpacks past the limit: a compression bomb is refused, not expanded.
    const bomb = gzipSync(Buffer.alloc(5 * 1024 * 1024));
    expect(await StructurePack.parse(bomb, 1024 * 1024)).toBeUndefined();
  });

  it('refuses entries that are not well formed', async () => {
    const entry = (name: string, used: number, body: string, length = body.length) =>
      `${name} ${String(used)} ${String(length)}\n${body}\n`;
    const header = `kawal-structure-pack ${String(PACK_FORMAT)} 3\n`;
    const parse = (body: string) => StructurePack.parse(gzipSync(header + body));
    expect(await parse(entry(key('a'), 1, text(1)))).toBeDefined();
    expect(await parse(entry('short', 1, text(1)))).toBeUndefined();
    expect(await parse(entry(key('a'), 1, text(1), 5))).toBeUndefined();
    expect(await parse(entry(key('a'), 9, text(1)))).toBeUndefined();
    expect(await parse(entry(key('a'), 1, 'not json at all'))).toBeUndefined();
    expect(await parse(entry(key('a'), 1, text(1)) + entry(key('a'), 1, text(1)))).toBeUndefined();
  });

  it('ignores a put with a malformed key or text', async () => {
    const pack = StructurePack.empty();
    await pack.put('nope', text(1));
    await pack.put(key('a'), 'garbage');
    expect(pack.size).toBe(0);
    expect(pack.changed).toBe(false);
  });
});
