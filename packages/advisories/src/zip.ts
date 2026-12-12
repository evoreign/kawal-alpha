import { inflateRawSync } from 'node:zlib';

import { KawalError } from '@kawal/core';

/** One file inside a ZIP archive. */
export interface ZipEntry {
  readonly name: string;
  readonly data: Buffer;
}

export interface ZipLimits {
  /** Largest uncompressed entry accepted. Default 16 MiB (an OSV record is a few KiB). */
  readonly maxEntryBytes: number;
}

const DEFAULT_LIMITS: ZipLimits = { maxEntryBytes: 16 * 1024 * 1024 };

const EOCD = 0x06054b50;
const ZIP64_EOCD = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const ZIP64_EXTRA = 0x0001;

/**
 * Reads every file entry of a ZIP archive held in memory (OSV's per-ecosystem `all.zip`). Supports
 * ZIP64, which archives with more than 65,535 entries need, and the "stored" and "deflate"
 * methods. The archive comes from the network, so every offset and size is bounds-checked, entries
 * have a size limit, and anything malformed throws `ZIP_INVALID`. Entries are yielded one at a time
 * in archive order, so the caller never holds the whole uncompressed archive (the npm one inflates
 * to well over a gigabyte); directories are skipped. Errors surface while iterating. Written here to
 * avoid a dependency (docs/conventions/dependencies.md).
 */
export function* readZip(
  archive: Buffer,
  limits: Partial<ZipLimits> = {},
): Generator<ZipEntry, void, undefined> {
  const { maxEntryBytes } = { ...DEFAULT_LIMITS, ...limits };
  const { count, offset } = findCentralDirectory(archive);
  let cursor = offset;
  for (let i = 0; i < count; i++) {
    need(archive, cursor, 46);
    if (archive.readUInt32LE(cursor) !== CENTRAL) {
      throw invalid('bad central directory entry');
    }
    const method = archive.readUInt16LE(cursor + 10);
    let compressedSize = archive.readUInt32LE(cursor + 20);
    let size = archive.readUInt32LE(cursor + 24);
    const nameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    let localOffset = archive.readUInt32LE(cursor + 42);
    need(archive, cursor + 46, nameLength + extraLength);
    const name = archive.toString('utf8', cursor + 46, cursor + 46 + nameLength);

    // ZIP64: values of 0xFFFFFFFF are in the extra field, in this order.
    const extra = archive.subarray(
      cursor + 46 + nameLength,
      cursor + 46 + nameLength + extraLength,
    );
    const zip64 = zip64Fields(extra);
    let next = 0;
    if (size === 0xffffffff) {
      size = zip64[next++] ?? fail('missing ZIP64 size');
    }
    if (compressedSize === 0xffffffff) {
      compressedSize = zip64[next++] ?? fail('missing ZIP64 compressed size');
    }
    if (localOffset === 0xffffffff) {
      localOffset = zip64[next] ?? fail('missing ZIP64 offset');
    }

    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) {
      continue;
    }
    if (size > maxEntryBytes) {
      throw invalid(
        `entry "${name.slice(0, 80)}" is ${String(size)} bytes (limit ${String(maxEntryBytes)})`,
      );
    }

    need(archive, localOffset, 30);
    if (archive.readUInt32LE(localOffset) !== LOCAL) {
      throw invalid('bad local header');
    }
    const dataStart =
      localOffset +
      30 +
      archive.readUInt16LE(localOffset + 26) +
      archive.readUInt16LE(localOffset + 28);
    need(archive, dataStart, compressedSize);
    const raw = archive.subarray(dataStart, dataStart + compressedSize);
    let data: Buffer;
    if (method === 0) {
      data = raw;
    } else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: maxEntryBytes });
      } catch (error) {
        throw invalid(`entry "${name.slice(0, 80)}" does not inflate`, error);
      }
    } else {
      throw invalid(`entry "${name.slice(0, 80)}" uses unsupported method ${String(method)}`);
    }
    if (data.length !== size) {
      throw invalid(`entry "${name.slice(0, 80)}" has the wrong size`);
    }
    yield { name, data };
  }
}

function findCentralDirectory(archive: Buffer): { count: number; offset: number } {
  // The end-of-central-directory record is in the last 22 + 65,535 (comment) bytes.
  const searchFrom = Math.max(0, archive.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = archive.length - 22; i >= searchFrom; i--) {
    if (archive.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) {
    throw invalid('no end-of-central-directory record');
  }
  let count = archive.readUInt16LE(eocd + 10);
  let offset = archive.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) {
    const locator = eocd - 20;
    need(archive, locator, 20);
    if (archive.readUInt32LE(locator) !== ZIP64_LOCATOR) {
      throw invalid('missing ZIP64 locator');
    }
    const record = toSafeNumber(archive.readBigUInt64LE(locator + 8));
    need(archive, record, 56);
    if (archive.readUInt32LE(record) !== ZIP64_EOCD) {
      throw invalid('bad ZIP64 end record');
    }
    count = toSafeNumber(archive.readBigUInt64LE(record + 32));
    offset = toSafeNumber(archive.readBigUInt64LE(record + 48));
  }
  return { count, offset };
}

function zip64Fields(extra: Buffer): number[] {
  for (let i = 0; i + 4 <= extra.length;) {
    const id = extra.readUInt16LE(i);
    const length = extra.readUInt16LE(i + 2);
    if (i + 4 + length > extra.length) {
      throw invalid('truncated extra field');
    }
    if (id === ZIP64_EXTRA) {
      const values: number[] = [];
      for (let j = i + 4; j + 8 <= i + 4 + length; j += 8) {
        values.push(toSafeNumber(extra.readBigUInt64LE(j)));
      }
      return values;
    }
    i += 4 + length;
  }
  return [];
}

function toSafeNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw invalid('size or offset is too large');
  }
  return Number(value);
}

function need(archive: Buffer, offset: number, length: number): void {
  if (offset < 0 || length < 0 || offset + length > archive.length) {
    throw invalid('offset or size points outside the archive');
  }
}

function fail(reason: string): never {
  throw invalid(reason);
}

function invalid(reason: string, cause?: unknown): KawalError {
  return new KawalError('ZIP_INVALID', `Invalid ZIP archive: ${reason}.`, { cause });
}
