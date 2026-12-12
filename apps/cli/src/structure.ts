import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { PACK_MAX_BYTES, StructurePack } from '@kawal/pipeline';
import type { ScanResult } from '@kawal/core';

/** The pack's name inside the sandbox: in through `/inputs`, the updated one out through `/scratch`. */
export const PACK_FILE = 'structure.pack';

/** The pack in `file`; an empty one when the file is missing, damaged or of another format. */
export async function loadPack(file: string): Promise<StructurePack> {
  try {
    const info = await stat(file);
    if (info.isFile() && info.size <= PACK_MAX_BYTES) {
      return (await StructurePack.parse(await readFile(file))) ?? StructurePack.empty();
    }
  } catch {
    // No pack yet.
  }
  return StructurePack.empty();
}

/**
 * Writes `pack` to `file` when it holds something new: to a temporary file beside it, then
 * renamed, so a reader never sees half a pack. A full or read-only disk only means more parsing.
 */
export async function savePack(file: string, pack: StructurePack): Promise<void> {
  try {
    const bytes = await pack.toBytes();
    if (bytes !== undefined) {
      await writeBytes(file, bytes);
    }
  } catch {
    // The cache is an optimization.
  }
}

/**
 * Keeps a pack a sandbox or VM wrote, after checking it: it came from a process that read
 * repository content, so it is accepted only if it is within the size limit and parses as a pack.
 * Returns whether it was kept; anything else leaves `file` as it was.
 */
export async function keepReturnedPack(file: string, returned: string): Promise<boolean> {
  try {
    const info = await stat(returned);
    if (!info.isFile() || info.size > PACK_MAX_BYTES) {
      return false;
    }
    const bytes = await readFile(returned);
    if ((await StructurePack.parse(bytes)) === undefined) {
      return false;
    }
    await writeBytes(file, bytes);
    return true;
  } catch {
    return false;
  }
}

async function writeBytes(file: string, bytes: Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, bytes);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/**
 * Runs `stage` with the pack kept in `file` (when there is one and the stage wants the map): it is
 * loaded first and saved after a stage that succeeded.
 */
export async function withPack(
  file: string | undefined,
  wanted: boolean,
  stage: (pack: StructurePack | undefined) => Promise<ScanResult>,
): Promise<ScanResult> {
  const pack = wanted && file !== undefined ? await loadPack(file) : undefined;
  const result = await stage(pack);
  if (pack !== undefined && file !== undefined) {
    await savePack(file, pack);
  }
  return result;
}
