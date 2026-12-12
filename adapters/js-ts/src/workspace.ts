import { compareStrings } from '@kawal/core';

/** At most this many dependency names are kept per package.json; the rest are cut. */
const MAX_DEPENDENCIES = 2_000;

/** At most this many `exports` subpaths are kept per package.json. */
const MAX_SUBPATHS = 500;

/** How deep a conditional `exports` value is followed. */
const MAX_CONDITION_DEPTH = 4;

/** Source extensions tried when a path names no file, in order. */
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/** Output folders whose files have a source counterpart in `src`. */
const OUTPUT_FOLDERS = ['dist', 'lib', 'build', 'out'];

/**
 * What one package.json says about the package it describes (FR-REACH-01). Read as data only: it
 * is never given to a tool and nothing in it is run. Cached per file, so it holds nothing that
 * depends on another file.
 */
export interface PackageInfo {
  /** The package.json path. */
  readonly file: string;
  readonly name?: string;
  /** Names in `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`. */
  readonly dependencies: readonly string[];
  /** Entry files as written, best first: `exports["."]`, `module`, `main`, `types`. */
  readonly entries: readonly string[];
  /** Whether `exports` is present: then only the subpaths it lists can be imported. */
  readonly hasExports: boolean;
  /** Whether `exports` names the package root (a `"."` key, a string, or conditions): without it Node refuses a bare import. */
  readonly exportsRoot: boolean;
  /** `exports` subpaths (`./x`, or a pattern with one `*`) with their files as written. */
  readonly subpaths: readonly (readonly [string, readonly string[]])[];
  /** `workspaces` globs (array form or `{ packages: [...] }`): the folders this package.json makes packages. */
  readonly workspaces: readonly string[];
}

/** A workspace declaration: package folders, as globs relative to `dir`, `!` for exclusions. */
export interface WorkspaceDeclaration {
  readonly dir: string;
  readonly patterns: readonly string[];
}

/** At most this many workspace globs are kept per declaration. */
const MAX_PATTERNS = 200;

/**
 * The globs of a `pnpm-workspace.yaml` `packages:` list in its plain block form (`- 'dir/*'`).
 * Anything unusual (inline lists, anchors, a missing key) gives undefined: no packages.
 */
export function parsePnpmWorkspace(text: string): string[] | undefined {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));
  if (start < 0 || !/^packages\s*:\s*(?:#.*)?$/.test(lines[start] ?? '')) {
    return undefined;
  }
  const patterns: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(?:#.*)?$/.test(line)) {
      continue;
    }
    const item = /^\s+-\s+(?:'([^']*)'|"([^"]*)"|([^\s#'"][^\s#]*))\s*(?:#.*)?$/.exec(line);
    if (item === null) {
      if (/^\S/.test(line)) {
        break;
      }
      return undefined;
    }
    patterns.push(item[1] ?? item[2] ?? item[3] ?? '');
  }
  return patterns.slice(0, MAX_PATTERNS);
}

/** The package a package.json describes, or undefined when the text is not a JSON object. */
export function describePackage(file: string, source: string): PackageInfo | undefined {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch {
    return undefined;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return undefined;
  }
  const record = json as Record<string, unknown>;
  const dependencies = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    const value = record[field];
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      for (const name of Object.keys(value)) {
        if (dependencies.size < MAX_DEPENDENCIES) {
          dependencies.add(name);
        }
      }
    }
  }
  const exportsField = record.exports;
  const subpaths: [string, string[]][] = [];
  const entries: string[] = [];
  const isMap =
    typeof exportsField === 'object' &&
    exportsField !== null &&
    !Array.isArray(exportsField) &&
    Object.keys(exportsField).some((key) => key.startsWith('.'));
  if (isMap) {
    for (const [key, value] of Object.entries(exportsField as Record<string, unknown>)) {
      // The root entry is kept whatever the number of subpaths; only subpaths are capped.
      if (key === '.') {
        entries.push(...leaves(value, 0));
      } else if (
        key.startsWith('.') &&
        subpaths.length < MAX_SUBPATHS &&
        key.split('*').length <= 2
      ) {
        subpaths.push([key, leaves(value, 0)]);
      }
    }
  } else if (exportsField !== undefined) {
    entries.push(...leaves(exportsField, 0));
  }
  // Like Node: with `exports`, a bare import reaches only what it lists, never `main` and the like.
  const hasExports = exportsField !== undefined && exportsField !== null;
  if (!hasExports) {
    for (const field of ['module', 'main', 'types', 'typings']) {
      const value = record[field];
      if (typeof value === 'string') {
        entries.push(value);
      }
    }
  }
  const workspacesField = record.workspaces;
  const globs = Array.isArray(workspacesField)
    ? workspacesField
    : typeof workspacesField === 'object' && workspacesField !== null
      ? (workspacesField as { packages?: unknown }).packages
      : undefined;
  const workspaces = (Array.isArray(globs) ? globs : [])
    .filter((glob): glob is string => typeof glob === 'string')
    .slice(0, MAX_PATTERNS);
  const name = record.name;
  return {
    file,
    ...(typeof name === 'string' && name !== '' ? { name } : {}),
    dependencies: [...dependencies].toSorted(compareStrings),
    entries: [...new Set(entries)].slice(0, 16),
    hasExports,
    exportsRoot: isMap ? Object.hasOwn(exportsField, '.') : hasExports,
    subpaths: subpaths.toSorted((a, b) => compareStrings(a[0], b[0])),
    workspaces,
  };
}

/** The conditions followed for server-side code, in order; `default` always comes last. */
const CONDITIONS = new Set(['node', 'import', 'require', 'types']);

/**
 * The file paths in an `exports` value: a string, or the strings under the conditions `node`,
 * `import`, `require` and `types` in written order, then `default`. Other conditions
 * (`browser`, `react-native`, `development`, ...) are not followed.
 */
function leaves(value: unknown, depth: number): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return depth >= MAX_CONDITION_DEPTH ? [] : value.flatMap((inner) => leaves(inner, depth + 1));
  }
  if (depth >= MAX_CONDITION_DEPTH || typeof value !== 'object' || value === null) {
    return [];
  }
  const record = value as Record<string, unknown>;
  return [
    ...Object.keys(record)
      .filter((key) => CONDITIONS.has(key))
      .flatMap((key) => leaves(record[key], depth + 1)),
    ...leaves(record.default, depth + 1),
  ];
}

/** The packages of one repository, to turn a bare import into one of its files. */
export interface Workspace {
  /**
   * The repository file a bare module specifier names (`@scope/pkg`, `@scope/pkg/sub`), or
   * undefined: not a package of this repository, not one the importing file depends on, a name two
   * package.json files claim, or no entry file found.
   */
  resolve(fromFile: string, specifier: string): string | undefined;
}

/** A workspace with no packages. */
export const NO_WORKSPACE: Workspace = { resolve: () => undefined };

/** Turns a bare specifier into a repository file through tsconfig `paths`/`baseUrl`, or undefined. */
export type AliasResolver = (fromFile: string, specifier: string) => string | undefined;

/**
 * The workspace of `packages` (the repository's package.json files). `known` says which source
 * files exist. A package name claimed by two package.json files is ambiguous and resolves nothing.
 * A package is reachable from a file only if the file lies in it or a package.json above the file
 * lists it as a dependency: that is when a package manager links it, and it keeps a fixture or
 * example folder that reuses a real package's name from taking that package's imports.
 */
export function createWorkspace(
  packages: readonly PackageInfo[],
  known: { has(path: string): boolean },
  declared: readonly WorkspaceDeclaration[] = [],
  aliases?: AliasResolver,
): Workspace {
  const packaged = createPackageWorkspace(packages, known, declared);
  if (aliases === undefined) {
    return packaged;
  }
  // A tsconfig alias is what the compiler follows first; with no file behind it, packages apply.
  return { resolve: (from, spec) => aliases(from, spec) ?? packaged.resolve(from, spec) };
}

function createPackageWorkspace(
  packages: readonly PackageInfo[],
  known: { has(path: string): boolean },
  declared: readonly WorkspaceDeclaration[],
): Workspace {
  const byName = new Map<string, PackageInfo | null>();
  const byDirectory = new Map<string, PackageInfo>();
  const declarations = [
    ...declared,
    ...packages
      .filter((info) => info.workspaces.length > 0)
      .map((info) => ({ dir: directoryOf(info.file), patterns: info.workspaces })),
  ];
  for (const info of packages) {
    if (info.file.split('/').includes('node_modules')) {
      continue;
    }
    byDirectory.set(directoryOf(info.file), info);
    // Only folders a workspace declaration lists are packages of this repository.
    if (info.name !== undefined && declarations.some((d) => lists(d, directoryOf(info.file)))) {
      byName.set(info.name, byName.has(info.name) ? null : info);
    }
  }
  if (byName.size === 0) {
    return NO_WORKSPACE;
  }
  const visible = new Map<string, boolean>();
  const reaches = (fromFile: string, name: string, own: PackageInfo): boolean => {
    for (let dir = directoryOf(fromFile); ; dir = directoryOf(dir)) {
      const key = `${dir}\0${name}`;
      let seen = visible.get(key);
      if (seen === undefined) {
        const candidate = byDirectory.get(dir);
        seen =
          candidate !== undefined && (candidate === own || candidate.dependencies.includes(name));
        visible.set(key, seen);
      }
      if (seen) {
        return true;
      }
      if (dir === '') {
        return false;
      }
    }
  };
  const entries = new Map<string, string | null>();
  return {
    resolve(fromFile, specifier) {
      const { name, subpath } = splitSpecifier(specifier);
      const info = byName.get(name);
      if (info === undefined || info === null || !reaches(fromFile, name, info)) {
        return undefined;
      }
      const key = `${name}\0${subpath}`;
      let file = entries.get(key);
      if (file === undefined) {
        file = subpath === '' ? entryOf(info, known) : subpathOf(info, subpath, known);
        entries.set(key, file ?? null);
      }
      return file ?? undefined;
    },
  };
}

/** Whether the declaration's globs include the folder `dir` and no `!` glob excludes it. */
function lists(declaration: WorkspaceDeclaration, dir: string): boolean {
  const prefix = declaration.dir === '' ? '' : `${declaration.dir}/`;
  if (!dir.startsWith(prefix) || dir === declaration.dir) {
    return false;
  }
  const segments = dir.slice(prefix.length).split('/');
  let included = false;
  for (const raw of declaration.patterns) {
    const negated = raw.startsWith('!');
    const pattern = (negated ? raw.slice(1) : raw).replace(/^\.\//, '').replace(/\/+$/, '');
    if (globMatches(pattern.split('/'), segments)) {
      included = !negated;
    }
  }
  return included;
}

/** A workspace glob longer than this (in segments or characters) is ignored: it comes from the repository. */
const MAX_GLOB_SEGMENTS = 32;
const MAX_GLOB_CHARS = 512;

/**
 * Glob match by folder segments: `*` inside one segment, `**` for any number of segments. The
 * pattern comes from the repository under analysis, so the match is bounded: each pattern and
 * segment position is decided once (many `**` stay polynomial), and a segment is matched without
 * a regular expression (many `*` cannot backtrack).
 */
export function globMatches(pattern: readonly string[], segments: readonly string[]): boolean {
  if (pattern.length > MAX_GLOB_SEGMENTS || pattern.join('/').length > MAX_GLOB_CHARS) {
    return false;
  }
  const memo = new Map<number, boolean>();
  const match = (p: number, s: number): boolean => {
    const key = p * (segments.length + 1) + s;
    const known = memo.get(key);
    if (known !== undefined) {
      return known;
    }
    const head = pattern[p];
    const segment = segments[s];
    const result =
      head === undefined
        ? segment === undefined
        : head === '**'
          ? match(p + 1, s) || (segment !== undefined && match(p, s + 1))
          : segment !== undefined && wildcard(head, segment) && match(p + 1, s + 1);
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

/** Whether `text` matches `pattern`, where `*` stands for any run of characters (greedy, with one restart point). */
function wildcard(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (pattern[p] === '*') {
      star = p;
      mark = t;
      p += 1;
    } else if (p < pattern.length && pattern[p] === text[t]) {
      p += 1;
      t += 1;
    } else if (star >= 0) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') {
    p += 1;
  }
  return p === pattern.length;
}

/** `@a/b/c` is package `@a/b`, subpath `c`; `a/b` is package `a`, subpath `b`. */
function splitSpecifier(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split('/');
  const size = specifier.startsWith('@') ? 2 : 1;
  return { name: parts.slice(0, size).join('/'), subpath: parts.slice(size).join('/') };
}

export function directoryOf(file: string): string {
  const slash = file.lastIndexOf('/');
  return slash < 0 ? '' : file.slice(0, slash);
}

export function joinPath(directory: string, relative: string): string | undefined {
  const parts = directory === '' ? [] : directory.split('/');
  for (const part of relative.split('/')) {
    if (part === '..') {
      if (parts.pop() === undefined) {
        return undefined;
      }
    } else if (part !== '.' && part !== '') {
      parts.push(part);
    }
  }
  return parts.join('/');
}

/** The package's entry file: as written if it exists, else its source, else `src/index`, `index`. */
function entryOf(info: PackageInfo, known: { has(path: string): boolean }): string | null {
  const directory = directoryOf(info.file);
  for (const entry of info.entries) {
    const found = fileFor(directory, entry, known);
    if (found !== undefined) {
      return found;
    }
  }
  // `exports` without a "." entry: Node refuses the bare import, so nothing resolves.
  if (info.hasExports && !info.exportsRoot) {
    return null;
  }
  return fileFor(directory, 'src/index', known) ?? fileFor(directory, 'index', known) ?? null;
}

function subpathOf(
  info: PackageInfo,
  subpath: string,
  known: { has(path: string): boolean },
): string | null {
  const directory = directoryOf(info.file);
  if (!info.hasExports) {
    return (
      fileFor(directory, subpath, known) ?? fileFor(directory, `src/${subpath}`, known) ?? null
    );
  }
  const wanted = `./${subpath}`;
  // Like Node: an exact key first, then the pattern with the longest prefix before the `*`.
  const exact = info.subpaths.find(([key]) => key === wanted);
  const patterns = info.subpaths
    .filter(([key]) => key.includes('*'))
    .toSorted(
      (x, y) =>
        y[0].indexOf('*') - x[0].indexOf('*') ||
        y[0].length - x[0].length ||
        compareStrings(x[0], y[0]),
    );
  for (const [key, files] of exact === undefined ? patterns : [exact]) {
    const star = key.indexOf('*');
    const matched =
      star < 0
        ? ''
        : wanted.startsWith(key.slice(0, star)) &&
            wanted.endsWith(key.slice(star + 1)) &&
            wanted.length >= key.length - 1
          ? wanted.slice(star, wanted.length - (key.length - star - 1))
          : undefined;
    if (matched === undefined) {
      continue;
    }
    for (const file of files) {
      const found = fileFor(directory, file.replace('*', matched), known);
      if (found !== undefined) {
        return found;
      }
    }
    return null;
  }
  return null;
}

/**
 * The repository file a package-relative path names: the file itself, else its source
 * counterpart (`dist|lib|build|out` to `src`, `.js` or `.d.ts` to `.ts` or `.tsx`), and a folder's
 * `index`. With `remap` false (tsconfig aliases) the `dist|lib|build|out` to `src` remap is off:
 * the literal file, an added extension, `.js` to `.ts` and a folder's `index` only.
 */
export function fileFor(
  directory: string,
  relative: string,
  known: { has(path: string): boolean },
  remap = true,
): string | undefined {
  const full = joinPath(directory, relative);
  if (full === undefined) {
    return undefined;
  }
  if (known.has(full)) {
    return full;
  }
  const base = full.replace(/(?:\.d\.[cm]?ts|\.[cm]?[jt]sx?)$/, '');
  const bases = [base];
  const inside = directory === '' ? '' : `${directory}/`;
  for (const folder of remap ? OUTPUT_FOLDERS : []) {
    if (base.startsWith(`${inside}${folder}/`)) {
      bases.push(`${inside}src/${base.slice(inside.length + folder.length + 1)}`);
    }
  }
  for (const candidate of bases) {
    for (const extension of SOURCE_EXTENSIONS) {
      if (known.has(`${candidate}${extension}`)) {
        return `${candidate}${extension}`;
      }
    }
    for (const extension of SOURCE_EXTENSIONS) {
      if (known.has(`${candidate}/index${extension}`)) {
        return `${candidate}/index${extension}`;
      }
    }
  }
  return undefined;
}
