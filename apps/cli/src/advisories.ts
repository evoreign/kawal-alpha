import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { buildSnapshot, loadSnapshot } from '@kawal/advisories';
import type { AdvisoryIndex, SnapshotManifest, SnapshotSource } from '@kawal/advisories';
import { KawalError } from '@kawal/core';

/** Kawal ecosystem ID → OSV ecosystem name, for the ecosystems Kawal can resolve. */
export const OSV_ECOSYSTEMS: Readonly<Record<string, string>> = {
  go: 'Go',
  npm: 'npm',
  pypi: 'PyPI',
};

const OSV_BUCKET = 'https://osv-vulnerabilities.storage.googleapis.com';
/** CISA's Known Exploited Vulnerabilities catalog (FR-PRIO-04). */
export const KEV_URL =
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
/** FIRST's daily EPSS scores, published at this address since 2025 (FR-PRIO-04). */
export const EPSS_URL = 'https://epss.empiricalsecurity.com/epss_scores-current.csv.gz';
/** The npm archive is about 220 MB today; refuse anything far larger. */
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
/**
 * A download fails only if no data arrives for this long. Large archives on a slow connection
 * keep going; a stalled connection doesn't hang the CLI.
 */
const IDLE_TIMEOUT_MS = 60_000;
const CURRENT = 'current.json';

/** Downloads one OSV archive. Network access lives in the app, never in packages. */
export type Download = (
  url: string,
  progress?: (received: number, total: number | undefined) => void,
) => Promise<{ bytes: Buffer; lastModified: string }>;

export const httpDownload: Download = async (url, progress) => {
  const controller = new AbortController();
  let idle = setTimeout(() => {
    controller.abort();
  }, IDLE_TIMEOUT_MS);
  const touch = (): void => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      controller.abort();
    }, IDLE_TIMEOUT_MS);
  };
  const failed = (reason: string, cause?: unknown) =>
    new KawalError('ADVISORY_DOWNLOAD_FAILED', `GET ${url}: ${reason}.`, { cause });
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok || response.body === null) {
      throw failed(`status ${String(response.status)}`);
    }
    const header = Number(response.headers.get('content-length') ?? '');
    const total = Number.isSafeInteger(header) && header > 0 ? header : undefined;
    if (total !== undefined && total > MAX_ARCHIVE_BYTES) {
      throw failed(`${String(total)} bytes is over the limit`);
    }
    const chunks: Uint8Array[] = [];
    let received = 0;
    for await (const chunk of response.body) {
      touch();
      received += chunk.length;
      if (received > MAX_ARCHIVE_BYTES) {
        throw failed('over the size limit');
      }
      chunks.push(chunk);
      progress?.(received, total);
    }
    const modified = response.headers.get('last-modified');
    return {
      bytes: Buffer.concat(chunks),
      lastModified: modified === null ? '' : new Date(modified).toISOString(),
    };
  } catch (error) {
    if (error instanceof KawalError) {
      throw error;
    }
    throw failed(
      controller.signal.aborted
        ? `no data for ${String(IDLE_TIMEOUT_MS / 1000)} s`
        : 'network error',
      error,
    );
  } finally {
    clearTimeout(idle);
  }
};

/**
 * `kawal advisories update`: downloads OSV's archive for each ecosystem, plus CISA's KEV catalog
 * and FIRST's EPSS scores, builds a snapshot, and makes it current. Every download must succeed,
 * so a snapshot never silently lacks exploit data. The snapshot is written to a temporary folder and renamed into place, then
 * `current.json` is replaced, so a failed update never leaves a half-written snapshot in use.
 */
export async function updateAdvisories(
  dir: string,
  ecosystems: readonly string[],
  download: Download,
  log: (line: string) => void,
): Promise<SnapshotManifest> {
  const sources: SnapshotSource[] = [];
  for (const ecosystem of ecosystems) {
    const osvEcosystem = OSV_ECOSYSTEMS[ecosystem];
    if (osvEcosystem === undefined) {
      throw new KawalError(
        'ADVISORY_ECOSYSTEM_UNKNOWN',
        `No advisory source for ecosystem "${ecosystem}".`,
      );
    }
    log(`downloading ${osvEcosystem} advisories from OSV…`);
    let reported = 0;
    const { bytes, lastModified } = await download(
      `${OSV_BUCKET}/${encodeURIComponent(osvEcosystem)}/all.zip`,
      (received, total) => {
        // One line per 25%, so logs stay short.
        const step = total === undefined ? 0 : Math.floor((received / total) * 4);
        if (step > reported) {
          reported = step;
          log(`  ${String(step * 25)}% of ${(Number(total) / 1e6).toFixed(0)} MB`);
        }
      },
    );
    sources.push({ ecosystem, osvEcosystem, archive: bytes, sourceDate: lastModified });
  }
  log('downloading the CISA KEV catalog…');
  const kev = (await download(KEV_URL)).bytes;
  log('downloading FIRST EPSS scores…');
  const epss = (await download(EPSS_URL)).bytes;
  log('building the snapshot…');
  const { manifest, files } = buildSnapshot(sources, { kev, epss });

  await mkdir(dir, { recursive: true });
  await removeLeftovers(dir);
  const previous = await previousSnapshotId(dir);
  const target = path.join(dir, manifest.id);
  if (await isIntactSnapshot(target)) {
    // Content-addressed: an intact folder with this ID already holds exactly these bytes, and a
    // running scan may be reading it, so it is reused rather than removed and rewritten.
    log(`snapshot ${manifest.id.slice(0, 12)} is already on disk; reusing it`);
  } else {
    await installSnapshot(target, manifest, files);
  }
  await writeCurrent(dir, manifest.id);
  const pruned = await pruneSnapshots(dir, new Set([manifest.id, previous ?? '']));
  if (pruned > 0) {
    log(`removed ${String(pruned)} old snapshot(s)`);
  }
  for (const entry of manifest.ecosystems) {
    log(
      `  ${entry.ecosystem}: ${String(entry.advisories)} advisories for ${String(entry.packages)} packages (OSV, ${entry.sourceDate || 'date unknown'})`,
    );
  }
  if (manifest.exploits !== undefined) {
    const { kev: kevCount, kevDate, epss: epssCount, epssDate } = manifest.exploits;
    log(
      `  exploits: ${String(kevCount)} CVEs in KEV (${kevDate || 'date unknown'}), ${String(epssCount)} with EPSS scores (${epssDate || 'date unknown'})`,
    );
  }
  log(`snapshot ${manifest.id.slice(0, 12)} is now current (${target})`);
  return manifest;
}

const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
/** Kawal's own leftovers from an update that stopped midway: staging and discarded folders, temp files. */
const LEFTOVER = /^(?:[0-9a-f]{64}\.(?:staging|discarded)-.+|current\.json\..+\.tmp)$/;

/** The snapshot `current.json` names now, or undefined if there is none or it is unreadable. */
async function previousSnapshotId(dir: string): Promise<string | undefined> {
  try {
    const folder = await currentSnapshotDir(dir);
    return folder === undefined ? undefined : path.basename(folder);
  } catch {
    return undefined;
  }
}

/** A leftover younger than this may belong to another update still running (a manual CLI run). */
const LEFTOVER_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * Removes staging, discarded and temporary entries left by an earlier update; nothing else. Only
 * entries at least an hour old go, so a second update running at the same time keeps its own.
 */
async function removeLeftovers(dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    if (!LEFTOVER.test(name)) {
      continue;
    }
    const entry = path.join(dir, name);
    const age = Date.now() - (await stat(entry)).mtimeMs;
    if (age >= LEFTOVER_MIN_AGE_MS) {
      await rm(entry, { recursive: true, force: true });
    }
  }
}

/**
 * Deletes snapshot folders (64 lowercase hex characters) except those in `keep`: the new current
 * one and the previous one, which a running scan may still read. Anything else in the folder is
 * left alone. Returns how many were deleted.
 */
async function pruneSnapshots(dir: string, keep: ReadonlySet<string>): Promise<number> {
  // Whatever `current.json` names right now is kept too: another update may have switched it
  // since this one started, and deleting that folder would leave `current.json` pointing nowhere.
  const kept = new Set(keep);
  const now = await previousSnapshotId(dir);
  if (now !== undefined) {
    kept.add(now);
  }
  let removed = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && SNAPSHOT_ID.test(entry.name) && !kept.has(entry.name)) {
      await rm(path.join(dir, entry.name), { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

/**
 * Writes a snapshot folder through a staging folder, so a reader never sees it half-written. If a
 * folder with this ID exists but failed verification, it is swapped out and only then deleted.
 */
async function installSnapshot(
  target: string,
  manifest: SnapshotManifest,
  files: ReadonlyMap<string, string>,
): Promise<void> {
  const unique = `${String(process.pid)}-${randomUUID()}`;
  const staging = `${target}.staging-${unique}`;
  const discarded = `${target}.discarded-${unique}`;
  let movedAside = false;
  try {
    await mkdir(staging);
    for (const [file, content] of files) {
      await writeFile(path.join(staging, file), content);
    }
    await writeFile(path.join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    if (await exists(target)) {
      await rename(target, discarded);
      movedAside = true;
    }
    try {
      await rename(staging, target);
    } catch (error) {
      // Put the old folder back: current.json may still point at it.
      if (movedAside) {
        await rename(discarded, target);
        movedAside = false;
      }
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  // Only after a successful swap. If restoring failed above, the old folder is kept for recovery.
  if (movedAside) {
    await rm(discarded, { recursive: true, force: true });
  }
}

/**
 * Points `current.json` at a snapshot ID. Each update writes its own temporary file and renames it
 * over `current.json`, so concurrent updates never share a temporary path, and a failed write
 * leaves the previous `current.json` in place and no temporary file behind.
 */
async function writeCurrent(dir: string, id: string): Promise<void> {
  const current = path.join(dir, CURRENT);
  const temporary = `${current}.${String(process.pid)}-${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ id })}\n`);
    await rename(temporary, current);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Whether `dir` holds a snapshot that passes every check `loadSnapshot` makes. */
async function isIntactSnapshot(dir: string): Promise<boolean> {
  if (!(await exists(dir))) {
    return false;
  }
  try {
    await openSnapshot(dir);
    return true;
  } catch {
    return false;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (isMissing(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * The folder of the current snapshot, or undefined if none was downloaded yet. Only a missing
 * `current.json` means "none": an unreadable or malformed one is reported, not ignored.
 */
export async function currentSnapshotDir(dir: string): Promise<string | undefined> {
  const file = path.join(dir, CURRENT);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw new KawalError('SNAPSHOT_INVALID', `Could not read ${file}.`, { cause: error });
  }
  let id: unknown;
  try {
    id = (JSON.parse(text) as { id?: unknown } | null)?.id;
  } catch (error) {
    throw new KawalError('SNAPSHOT_INVALID', `${file} is not valid JSON.`, { cause: error });
  }
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
    throw new KawalError('SNAPSHOT_INVALID', `${file} is malformed.`);
  }
  return path.join(dir, id);
}

/**
 * Opens a snapshot folder written by `updateAdvisories`. The manifest is passed to `loadSnapshot`
 * unparsed-as-trusted: it is validated there before any data file it names is read.
 */
export async function openSnapshot(
  snapshotDir: string,
  normalizeName?: (ecosystem: string, name: string) => string,
  options: { readonly lazy?: boolean } = {},
): Promise<AdvisoryIndex> {
  const manifestFile = path.join(snapshotDir, 'manifest.json');
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  } catch (error) {
    throw new KawalError('SNAPSHOT_INVALID', `Could not read ${manifestFile}.`, { cause: error });
  }
  // File names are checked against the schema's pattern before this callback runs.
  return loadSnapshot(
    manifest,
    (file) => readFileSync(path.join(snapshotDir, file), 'utf8'),
    normalizeName,
    options,
  );
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}
