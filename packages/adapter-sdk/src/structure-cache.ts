import { sha256Hex } from '@kawal/core';

/**
 * The version of the cached file format and of what adapters put in it. Bump it when an adapter's
 * per-file extraction changes, so old entries are not served (adapter versions do not move with
 * every change).
 */
export const STRUCTURE_FORMAT = 2;

/** Where per-file structure is kept between scans (ADR-019 step 1). */
export interface StructureCache {
  /** The stored text for `key`, or undefined. */
  get(key: string): Promise<string | undefined>;
  put(key: string, text: string): Promise<void>;
  /** Told once per use of a file's structure: read from the cache, or parsed. */
  note(file: string, outcome: 'cached' | 'parsed'): void;
}

/** The repository files a per-file extraction may ask about (to resolve an import). */
export interface FileSet {
  has(path: string): boolean;
}

interface Entry {
  /** What the extraction asked of the file set, and what it was told. */
  readonly probes: readonly (readonly [string, boolean])[];
  readonly value?: unknown;
}

/**
 * The structure one file yields on its own, served from the cache when an entry for the same
 * content, path, adapter, version and format exists, and parsed (then stored) otherwise.
 *
 * Some extractions look at which other files exist (an import resolves to a file only if it is
 * there). Their answers are recorded as probes next to the value, and an entry is served only if
 * every probe still gets the same answer; otherwise the file is parsed again. A cached entry
 * therefore always equals a fresh parse. The path is part of the key because IDs embed it.
 */
export async function structureOfFile<T>(options: {
  readonly cache: StructureCache | undefined;
  readonly adapter: { readonly id: string; readonly version: string };
  /** What is extracted: `routes`, `calls`. One entry per facet. */
  readonly facet: string;
  readonly file: string;
  /**
   * The file's text, or a function that reads it. With a function and a `contentId`, a cache hit
   * reads nothing.
   */
  readonly source: string | (() => Promise<string>);
  /**
   * An ID that changes whenever the file's content does (a git blob ID from the caller), so a
   * cache hit needs neither the text nor its hash. Without it, the hash of the text is the ID.
   */
  readonly contentId?: string;
  readonly known: FileSet;
  readonly compute: (known: FileSet, source: string) => T;
}): Promise<T> {
  const { cache, adapter, facet, file, known, compute } = options;
  let text: string | undefined = typeof options.source === 'string' ? options.source : undefined;
  const read = async (): Promise<string> => {
    text ??= await (options.source as () => Promise<string>)();
    return text;
  };
  if (cache === undefined) {
    return compute(known, await read());
  }
  const id =
    options.contentId === undefined
      ? `sha256:${sha256Hex(await read())}`
      : `id:${options.contentId}`;
  const key = sha256Hex(
    [String(STRUCTURE_FORMAT), adapter.id, adapter.version, facet, file, id].join('\0'),
  );
  const stored = await cache.get(key);
  if (stored !== undefined) {
    const entry = decode(stored);
    if (entry?.probes.every(([path, found]) => known.has(path) === found) === true) {
      cache.note(file, 'cached');
      return entry.value as T;
    }
  }
  const probes: [string, boolean][] = [];
  const source = await read();
  const value = compute(
    {
      has: (path) => {
        const found = known.has(path);
        probes.push([path, found]);
        return found;
      },
    },
    source,
  );
  cache.note(file, 'parsed');
  await cache.put(key, encode({ probes, ...(value === undefined ? {} : { value }) }));
  return value;
}

/** Maps become `{ "$map": [[key, value], ...] }`, so structure holding Maps survives JSON. */
function encode(entry: Entry): string {
  return JSON.stringify(entry, (_key, value: unknown) =>
    value instanceof Map ? { $map: [...value] } : value,
  );
}

function decode(text: string): Entry | undefined {
  try {
    const entry = JSON.parse(text, (_key, value: unknown) =>
      typeof value === 'object' && value !== null && '$map' in value && Array.isArray(value.$map)
        ? new Map((value as { $map: [unknown, unknown][] }).$map)
        : value,
    ) as unknown;
    if (
      typeof entry === 'object' &&
      entry !== null &&
      Array.isArray((entry as Entry).probes) &&
      (entry as Entry).probes.every(
        (probe) =>
          Array.isArray(probe) && typeof probe[0] === 'string' && typeof probe[1] === 'boolean',
      )
    ) {
      return entry as Entry;
    }
  } catch {
    // A damaged entry is a miss.
  }
  return undefined;
}
