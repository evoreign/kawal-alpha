import { parseDocument } from 'yaml';

/** One installed version found in a yarn lockfile. */
export interface YarnEntry {
  readonly name: string;
  readonly version: string;
  /** The `name@range` descriptors this entry satisfies, as written in the lockfile. */
  readonly descriptors: readonly string[];
  /** 1-based line of the entry in the lockfile. */
  readonly line: number;
  /** What it depends on: package name to the range written in the lockfile. */
  readonly dependencies: Readonly<Record<string, string>>;
}

/**
 * Reads a yarn lockfile: classic (`# yarn lockfile v1`) or Berry (`__metadata:`, YAML). Returns the
 * registry packages with their exact versions, and nothing for anything it cannot read, so a
 * damaged file contributes no guessed versions. Workspace packages, patches, git, file, and link
 * sources are skipped: they are not registry releases an advisory can name.
 */
export function readYarnLock(text: string): YarnEntry[] {
  return /^__metadata:/m.test(text) ? readBerry(text) : readClassic(text);
}

/** Splits `a@^1, "b@npm:2"` into descriptors, removing quotes. */
function splitDescriptors(key: string): string[] {
  return key
    .split(',')
    .map((part) => part.trim().replace(/^"(.*)"$/, '$1'))
    .filter((part) => part !== '');
}

/** `lodash@^4.17.0` → `lodash`, `@scope/pkg@npm:^1` → `@scope/pkg`. */
export function nameOfDescriptor(descriptor: string): string | undefined {
  const at = descriptor.indexOf('@', 1);
  return at === -1 ? undefined : descriptor.slice(0, at);
}

function readClassic(text: string): YarnEntry[] {
  const entries: YarnEntry[] = [];
  const lines = text.split('\n');
  for (const [index, raw] of lines.entries()) {
    // An entry starts at column 0 and ends with a colon: `lodash@^4.17.15, lodash@^4.17.20:`
    if (raw === '' || raw.startsWith('#') || raw.startsWith(' ') || !raw.trimEnd().endsWith(':')) {
      continue;
    }
    const descriptors = splitDescriptors(raw.trimEnd().slice(0, -1));
    const name = descriptors[0] === undefined ? undefined : nameOfDescriptor(descriptors[0]);
    let version: string | undefined;
    let resolved: string | undefined;
    const dependencies: Record<string, string> = {};
    let inDependencies = false;
    for (const field of lines.slice(index + 1)) {
      if (field !== '' && !field.startsWith(' ')) {
        break;
      }
      if (/^ {2}\S/.test(field)) {
        inDependencies = /^ {2}dependencies:\s*$/.test(field);
      } else if (inDependencies) {
        const dependency = /^ {4}("?)(@?[^\s"]+)\1 "?([^"]*)"?\s*$/.exec(field);
        if (dependency?.[2] !== undefined && dependency[3] !== undefined) {
          dependencies[dependency[2]] = dependency[3];
        }
      }
      const version1 = /^ {2}version "([^"]+)"/.exec(field);
      const resolved1 = /^ {2}resolved "([^"]+)"/.exec(field);
      version ??= version1?.[1];
      resolved ??= resolved1?.[1];
    }
    // `resolved` is the registry tarball for a registry package; git and file sources differ.
    if (name !== undefined && version !== undefined && isRegistry(resolved)) {
      entries.push({ name, version, descriptors, line: index + 1, dependencies });
    }
  }
  return entries;
}

function isRegistry(resolved: string | undefined): boolean {
  return resolved === undefined || /^https?:\/\/[^ ]+\.(?:tgz|tar\.gz)(?:#.*)?$/.test(resolved);
}

function readBerry(text: string): YarnEntry[] {
  const document = parseDocument(text, { schema: 'core', merge: false, uniqueKeys: false });
  if (document.errors.length > 0) {
    return [];
  }
  let data: unknown;
  try {
    data = document.toJS({ maxAliasCount: 0 });
  } catch {
    return [];
  }
  if (typeof data !== 'object' || data === null) {
    return [];
  }
  const lines = text.split('\n');
  const entries: YarnEntry[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (key === '__metadata' || typeof value !== 'object' || value === null) {
      continue;
    }
    const entry = value as { version?: unknown; resolution?: unknown; dependencies?: unknown };
    const descriptors = splitDescriptors(key);
    // A registry package resolves to `name@npm:1.2.3`; workspaces, patches, git and file sources
    // use other protocols. The name in the resolution is the package really installed, which
    // differs from the descriptor's for an npm alias (`esbuild@npm:esbuild-wasm@^0.23.0`).
    const resolution = typeof entry.resolution === 'string' ? entry.resolution : '';
    const resolved = /^(@?[^@/]+(?:\/[^@/]+)?)@npm:([^:%]+)$/.exec(resolution);
    const name = resolved?.[1];
    if (name === undefined || typeof entry.version !== 'string') {
      continue;
    }
    const first = descriptors[0] ?? key;
    const line = lines.findIndex((l) => l.startsWith(`"${first}`) || l.startsWith(first));
    entries.push({
      name,
      version: entry.version,
      descriptors,
      line: line === -1 ? 1 : line + 1,
      dependencies: stringRecord(entry.dependencies),
    });
  }
  return entries;
}

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string') {
        out[key] = item;
      }
    }
  }
  return out;
}
