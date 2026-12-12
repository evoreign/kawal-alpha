import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { PACK_MAX_BYTES, StructurePack } from '@kawal/pipeline';

/**
 * Keeps a structure pack a scan returned, after checking it (ADR-019 step 2). The bytes came from
 * a process that read repository content (the sandbox, the VM), so they are untrusted: a pack is
 * kept only if it is within the size limit and parses as one. Anything else leaves `file` as it
 * was, so a bad pack costs the repository its cache for one scan at most. Returns whether kept.
 *
 * Residual risk: a compromised stage could write a well-formed pack with wrong entries, and a
 * later scan of that one repository would serve them. Entries feed the repository map, which
 * scores that repository's changes (reachability, missing guard), so wrong entries could raise or
 * lower a finding's score there. The pack is per repository, so it can poison no other one.
 */
export async function keepPack(file: string, bytes: Uint8Array): Promise<boolean> {
  if (bytes.byteLength > PACK_MAX_BYTES || (await StructurePack.parse(bytes)) === undefined) {
    return false;
  }
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, bytes);
    await rename(temp, file);
    return true;
  } catch {
    await rm(temp, { force: true });
    return false;
  }
}

/** The pack's bytes, or undefined when there is none yet (or it is too large to be one). */
export async function readPack(file: string): Promise<Buffer | undefined> {
  try {
    const info = await stat(file);
    return info.isFile() && info.size <= PACK_MAX_BYTES ? await readFile(file) : undefined;
  } catch {
    return undefined;
  }
}

/** Marks the pack as used now, so the daily prune drops the packs of idle repositories first. */
export async function touchPack(file: string): Promise<void> {
  const now = new Date();
  await utimes(file, now, now).catch(() => undefined);
}
