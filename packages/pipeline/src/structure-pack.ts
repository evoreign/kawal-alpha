import { gunzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';

import type { StructureStore } from './structure.ts';

const gunzipAsync = promisify(gunzip);
const gzipAsync = promisify(gzip);

/** The version of the pack's layout. A pack of another version is read as empty. */
export const PACK_FORMAT = 1;
/** What a pack may hold once unpacked (entry text and framing); the least recently used go first. */
export const PACK_MAX_BYTES = 64 * 1024 * 1024;
/** One entry is the structure of one file and facet: far smaller than this unless hostile. */
const ENTRY_MAX_BYTES = 8 * 1024 * 1024;
const KEY = /^[0-9a-f]{64}$/;
const HEADER = /^kawal-structure-pack (\d+) (\d+)$/;
const ENTRY_HEAD = /^([0-9a-f]{64}) (\d+) (\d+)$/;
/** Every entry is the JSON the cache wrote: an object that starts with its probes. */
const ENTRY_START = '{"probes":';

interface Slot {
  /** The scan (a counter) that last used the entry. */
  used: number;
  /** Its text, kept as bytes until something asks for it. */
  bytes: Buffer;
}

/**
 * The structure cache of one repository as one value (ADR-019 step 2): loaded once from a single
 * gzip'd file, served from memory, and written once at the end of the pass, only if it changed.
 *
 * Layout, before gzip: a header line `kawal-structure-pack <format> <scan>`, then per entry a line
 * `<key> <last used scan> <byte length>`, the entry's text, and a newline. No clock is involved:
 * "last used" is a counter of scans, and when the pack is over `maxBytes` the entries used longest
 * ago are dropped first (ties by key).
 *
 * A pack is untrusted input wherever it came from a process that read repository content (the
 * sandbox, the VM). {@link StructurePack.parse} accepts only a well-formed pack within the size
 * limits and returns `undefined` for anything else, which callers treat as an empty cache.
 */
export class StructurePack implements StructureStore {
  readonly #slots: Map<string, Slot>;
  readonly #scan: number;
  #changed = false;

  /** Use `empty()` or `parse()`; the constructor is for them. */
  constructor(slots: Map<string, Slot>, scan: number) {
    this.#slots = slots;
    this.#scan = scan;
  }

  /** A pack with nothing in it. */
  static empty(): StructurePack {
    return new StructurePack(new Map(), 1);
  }

  /**
   * Reads a pack from its file's bytes: `undefined` when it is damaged, of another format, or too
   * large (compressed or unpacked). Never throws.
   */
  static async parse(
    bytes: Uint8Array,
    maxBytes: number = PACK_MAX_BYTES,
  ): Promise<StructurePack | undefined> {
    try {
      if (bytes.byteLength > maxBytes) {
        return undefined;
      }
      const raw = await gunzipAsync(bytes, { maxOutputLength: maxBytes });
      return unpack(raw, maxBytes);
    } catch {
      return undefined;
    }
  }

  /** The stored text for `key`, or undefined. A hit counts as a use in this scan. */
  get(key: string): Promise<string | undefined> {
    const slot = this.#slots.get(key);
    if (slot === undefined) {
      return Promise.resolve(undefined);
    }
    // Not a change by itself: the file is rewritten only when something is added or dropped.
    slot.used = this.#scan;
    return Promise.resolve(slot.bytes.toString('utf8'));
  }

  put(key: string, text: string): Promise<void> {
    if (KEY.test(key) && text.startsWith(ENTRY_START)) {
      const bytes = Buffer.from(text, 'utf8');
      if (bytes.byteLength <= ENTRY_MAX_BYTES) {
        this.#slots.set(key, { used: this.#scan, bytes });
        this.#changed = true;
      }
    }
    return Promise.resolve();
  }

  /** How many entries it holds. */
  get size(): number {
    return this.#slots.size;
  }

  /** Whether the pack holds something the file it was read from does not. */
  get changed(): boolean {
    return this.#changed;
  }

  /**
   * The pack's file, or `undefined` when nothing changed since it was read (the file on disk is
   * still right). Drops the least recently used entries first when it is over `maxBytes`.
   */
  async toBytes(maxBytes: number = PACK_MAX_BYTES): Promise<Uint8Array | undefined> {
    if (!this.#changed) {
      return undefined;
    }
    const order = [...this.#slots].toSorted(
      ([ak, a], [bk, b]) => b.used - a.used || (ak < bk ? -1 : ak > bk ? 1 : 0),
    );
    // Most recently used first, so the cut falls on the oldest.
    const kept: [string, Slot][] = [];
    let total = 64;
    for (const entry of order) {
      const cost = entry[1].bytes.byteLength + 64 + 20;
      if (total + cost > maxBytes) {
        continue;
      }
      total += cost;
      kept.push(entry);
    }
    kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: Buffer[] = [
      Buffer.from(`kawal-structure-pack ${String(PACK_FORMAT)} ${String(this.#scan)}\n`),
    ];
    for (const [key, slot] of kept) {
      parts.push(
        Buffer.from(`${key} ${String(slot.used)} ${String(slot.bytes.byteLength)}\n`),
        slot.bytes,
        Buffer.from('\n'),
      );
    }
    return gzipAsync(Buffer.concat(parts), { level: 4 });
  }
}

function unpack(raw: Buffer, maxBytes: number): StructurePack | undefined {
  if (raw.byteLength > maxBytes) {
    return undefined;
  }
  let at = raw.indexOf(10);
  const header = at < 0 ? null : HEADER.exec(raw.toString('latin1', 0, at));
  if (header === null || Number(header[1]) !== PACK_FORMAT) {
    return undefined;
  }
  const lastScan = Number(header[2]);
  if (!Number.isSafeInteger(lastScan)) {
    return undefined;
  }
  const slots = new Map<string, Slot>();
  at += 1;
  while (at < raw.byteLength) {
    const end = raw.indexOf(10, at);
    const head =
      end < 0 || end - at > 120 ? null : ENTRY_HEAD.exec(raw.toString('latin1', at, end));
    if (head === null) {
      return undefined;
    }
    const [, key = '', usedText = '', lengthText = ''] = head;
    const used = Number(usedText);
    const length = Number(lengthText);
    const from = end + 1;
    if (
      slots.has(key) ||
      !Number.isSafeInteger(used) ||
      used > lastScan ||
      length > ENTRY_MAX_BYTES ||
      from + length >= raw.byteLength ||
      raw[from + length] !== 10 ||
      raw.toString('latin1', from, from + ENTRY_START.length) !== ENTRY_START
    ) {
      return undefined;
    }
    slots.set(key, { used, bytes: raw.subarray(from, from + length) });
    at = from + length + 1;
  }
  // The pack is a new scan once it is used.
  return new StructurePack(slots, lastScan + 1);
}
