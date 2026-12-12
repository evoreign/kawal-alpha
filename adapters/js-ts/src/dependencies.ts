import { parseDocument } from 'yaml';

import { traceDependencies } from '@kawal/adapter-sdk';
import type { DependencyProvider, RepoReader, ResolvedDependency } from '@kawal/adapter-sdk';
import { compareStrings } from '@kawal/core';

import { readYarnLock } from './yarn-lock.ts';

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * npm-ecosystem dependencies (FR-SCA-01): for each `package.json` outside `node_modules/`, the
 * versions installed according to the lockfile next to it (`npm-shrinkwrap.json`,
 * `package-lock.json` v1/v2/v3, `yarn.lock` classic or Berry, or `pnpm-lock.yaml` v6/v9). A
 * workspace member without a lockfile of its own uses the one at its workspace root. Without a
 * lockfile, only exact pins in `package.json` count. A direct dependency points at its line in `package.json`; a transitive one
 * at its lockfile entry. Files are untrusted: anything unparsable is skipped, never guessed at.
 * Git, file, link, and workspace sources are not registry releases and are skipped.
 */
export const npmDependencies: DependencyProvider = {
  async resolve(repo) {
    const out = new Map<string, ResolvedDependency>();
    const manifests = repo.files.filter(
      (file) => baseName(file) === 'package.json' && !file.split('/').includes('node_modules'),
    );
    for (const manifest of manifests) {
      for (const dependency of await resolveProject(repo, manifest)) {
        const key = [
          dependency.name,
          dependency.version,
          dependency.location.file,
          dependency.location.startLine,
        ].join('\u0000');
        out.set(key, dependency);
      }
    }
    return [...out.values()].toSorted(
      (a, b) =>
        compareStrings(a.name, b.name) ||
        compareStrings(a.version, b.version) ||
        compareStrings(a.location.file, b.location.file) ||
        a.location.startLine - b.location.startLine,
    );
  },
  companions(changed, all) {
    const changedSet = new Set(changed);
    const wanted = new Set<string>();
    const isProjectFile = (file: string): boolean =>
      PROJECT_FILES.has(baseName(file)) && !file.split('/').includes('node_modules');
    for (const file of changed.filter(isProjectFile)) {
      const dir = file.slice(0, file.length - baseName(file).length);
      if (baseName(file) === 'package.json') {
        // The lockfile beside it, or the workspace root's above it.
        const parts = dir.split('/').filter((part) => part !== '');
        for (let depth = parts.length; depth >= 0; depth--) {
          const ancestor = depth === 0 ? '' : `${parts.slice(0, depth).join('/')}/`;
          for (const name of PROJECT_FILES) {
            wanted.add(`${ancestor}${name}`);
          }
        }
      } else {
        // A lockfile or workspace file: every project it may decide, below it.
        for (const candidate of all) {
          if (candidate.startsWith(dir) && isProjectFile(candidate)) {
            wanted.add(candidate);
          }
        }
      }
    }
    return all.filter((file) => wanted.has(file) && !changedSet.has(file)).toSorted(compareStrings);
  },
};

interface Installed {
  readonly name: string;
  readonly version: string;
  /** Installed at the top level of node_modules, where the project's own imports resolve. */
  readonly topLevel: boolean;
  readonly line: number;
  /** The packages it depends on, as `name@version`. */
  readonly deps: readonly string[];
}

async function resolveProject(repo: RepoReader, manifest: string): Promise<ResolvedDependency[]> {
  const manifestText = await readOrUndefined(repo, manifest);
  if (manifestText === undefined) {
    return [];
  }
  const declared = declaredDependencies(manifestText);
  if (declared === undefined) {
    return [];
  }
  const dir = manifest.slice(0, manifest.length - 'package.json'.length);
  const files = new Set(repo.files);
  const lockfile = await findLockfile(repo, files, dir);

  let installed: Installed[];
  if (lockfile === undefined) {
    installed = [...declared]
      .filter(([, range]) => EXACT.test(range))
      .map(([name, version]) => ({ name, version, topLevel: true, line: 1, deps: [] }));
  } else {
    // A lockfile that can't be read (too large, unreadable) means the installed versions are
    // unknown: the project contributes nothing rather than guessed versions.
    const text = await readOrUndefined(repo, lockfile);
    if (text === undefined) {
      return [];
    }
    installed = lockfile.endsWith('.yaml')
      ? fromPnpmLock(text)
      : lockfile.endsWith('yarn.lock')
        ? fromYarnLock(text, declared)
        : fromNpmLock(text);
  }

  const traces = traceInstalled(installed, declared, devOnlyNames(manifestText));
  const manifestLines = manifestText.split('\n');
  return installed.map(({ name, version, topLevel, line }) => {
    const direct = topLevel && declared.has(name);
    const location =
      direct || lockfile === undefined
        ? { file: manifest, startLine: declarationLine(manifestLines, name), endLine: 0 }
        : { file: lockfile, startLine: line, endLine: 0 };
    const trace = traces.get(`${name}@${version}`);
    return {
      ecosystem: 'npm',
      name,
      version,
      direct,
      ...(trace === undefined ? {} : { scope: trace.scope, via: trace.via }),
      location: { ...location, endLine: location.startLine },
    };
  });
}

/**
 * Why each installed package is there: the shortest chain from a declared dependency, and whether
 * only development dependencies lead to it. Empty when the lockfile gives no edges.
 */
function traceInstalled(
  installed: readonly Installed[],
  declared: ReadonlyMap<string, string>,
  devOnly: ReadonlySet<string>,
): ReturnType<typeof traceDependencies> {
  const edges = new Map<string, string[]>();
  const prodRoots: string[] = [];
  const devRoots: string[] = [];
  for (const entry of installed) {
    const id = `${entry.name}@${entry.version}`;
    edges.set(id, [...(edges.get(id) ?? []), ...entry.deps]);
    if (entry.topLevel && declared.has(entry.name)) {
      (devOnly.has(entry.name) ? devRoots : prodRoots).push(id);
    }
  }
  return traceDependencies({
    edges,
    prodRoots,
    devRoots,
    nameOf: (id) => id.slice(0, id.lastIndexOf('@')),
  });
}

const LOCKFILES = ['npm-shrinkwrap.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
/** The files that decide a project's installed versions. */
const PROJECT_FILES = new Set([...LOCKFILES, 'package.json', 'pnpm-workspace.yaml']);

/**
 * The lockfile that decides a project's installed versions: one beside its package.json, or, for a
 * member of a workspace (a parent `package.json` with `workspaces`, or a `pnpm-workspace.yaml`),
 * the one at the workspace root.
 */
async function findLockfile(
  repo: RepoReader,
  files: ReadonlySet<string>,
  dir: string,
): Promise<string | undefined> {
  const own = LOCKFILES.map((name) => `${dir}${name}`).find((path) => files.has(path));
  if (own !== undefined) {
    return own;
  }
  const parts = dir.split('/').filter((part) => part !== '');
  for (let depth = parts.length - 1; depth >= 0; depth--) {
    const root = depth === 0 ? '' : `${parts.slice(0, depth).join('/')}/`;
    const lock = LOCKFILES.map((name) => `${root}${name}`).find((path) => files.has(path));
    if (lock === undefined) {
      continue;
    }
    const manifestText = await readOrUndefined(repo, `${root}package.json`);
    const declaresWorkspaces =
      files.has(`${root}pnpm-workspace.yaml`) ||
      (manifestText !== undefined && /"workspaces"\s*:/.test(manifestText));
    return declaresWorkspaces ? lock : undefined;
  }
  return undefined;
}

/** Declared names and ranges from package.json, or undefined if it isn't a JSON object. */
function declaredDependencies(text: string): Map<string, string> | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(data)) {
    return undefined;
  }
  const declared = new Map<string, string>();
  for (const section of SECTIONS) {
    const entries = data[section];
    if (isObject(entries)) {
      for (const [name, range] of Object.entries(entries)) {
        if (typeof range === 'string') {
          declared.set(name, range.trim());
        }
      }
    }
  }
  return declared;
}

/** Names declared only under `devDependencies`. */
function devOnlyNames(text: string): Set<string> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return new Set();
  }
  const names = (section: string): string[] =>
    isObject(data) && isObject(data[section]) ? Object.keys(data[section]) : [];
  const prod = new Set([...names('dependencies'), ...names('optionalDependencies')]);
  return new Set(names('devDependencies').filter((name) => !prod.has(name)));
}

/**
 * yarn.lock, classic or Berry. A package is direct (top level) when the project declares it and
 * the entry satisfies the declared range; every other entry is transitive.
 */
function fromYarnLock(text: string, declared: ReadonlyMap<string, string>): Installed[] {
  const entries = readYarnLock(text).filter((entry) => EXACT.test(entry.version));
  const byDescriptor = new Map<string, string>();
  for (const entry of entries) {
    for (const descriptor of entry.descriptors) {
      byDescriptor.set(descriptor, `${entry.name}@${entry.version}`);
    }
  }
  return entries.map((entry) => {
    const range = declared.get(entry.name);
    const topLevel =
      range !== undefined &&
      entry.descriptors.some(
        (d) => d === `${entry.name}@${range}` || d === `${entry.name}@npm:${range}`,
      );
    const deps = Object.entries(entry.dependencies)
      .map(
        ([name, wanted]) =>
          byDescriptor.get(`${name}@${wanted}`) ?? byDescriptor.get(`${name}@npm:${wanted}`),
      )
      .filter((id): id is string => id !== undefined);
    return { name: entry.name, version: entry.version, topLevel, line: entry.line, deps };
  });
}

/** lockfileVersion 1: a tree of `dependencies`, each with its nested `dependencies`. */
function fromNpmLockV1(tree: Record<string, unknown>, lines: readonly string[]): Installed[] {
  const installed: Installed[] = [];
  /** `requires` resolved the way Node would: the package's own nested modules, then each level up. */
  const resolveRequires = (
    entry: Record<string, unknown>,
    scopes: readonly unknown[],
  ): string[] => {
    const requires = isObject(entry.requires) ? Object.keys(entry.requires) : [];
    const deps: string[] = [];
    for (const name of requires) {
      for (const scope of [entry.dependencies, ...scopes]) {
        const found = isObject(scope) ? scope[name] : undefined;
        if (isObject(found)) {
          if (typeof found.version === 'string' && EXACT.test(found.version)) {
            deps.push(`${name}@${found.version}`);
          }
          break;
        }
      }
    }
    return deps;
  };
  const walk = (level: Record<string, unknown>, top: boolean, outer: readonly unknown[]): void => {
    for (const [name, entry] of Object.entries(level)) {
      if (!isObject(entry)) {
        continue;
      }
      // Registry packages have an exact `version`; git, file, and link sources do not.
      if (typeof entry.version === 'string' && EXACT.test(entry.version)) {
        installed.push({
          name,
          version: entry.version,
          topLevel: top,
          line: lineOf(lines, (line) => line.includes(`${JSON.stringify(name)}: {`)),
          deps: resolveRequires(entry, [level, ...outer]),
        });
      }
      if (isObject(entry.dependencies)) {
        walk(entry.dependencies, false, [level, ...outer]);
      }
    }
  };
  walk(tree, true, []);
  return installed;
}

/** package-lock.json / npm-shrinkwrap.json: lockfileVersion 2 or 3 (`packages`), or 1 (`dependencies`). */
function fromNpmLock(text: string): Installed[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (isObject(data) && !isObject(data.packages) && isObject(data.dependencies)) {
    return fromNpmLockV1(data.dependencies, text.split('\n'));
  }
  if (!isObject(data) || !isObject(data.packages)) {
    return [];
  }
  const lines = text.split('\n');
  const packages = data.packages;
  const nameAt = (key: string, entry: Record<string, unknown>): string => {
    const at = key.lastIndexOf('node_modules/');
    return typeof entry.name === 'string' ? entry.name : key.slice(at + 'node_modules/'.length);
  };
  /** Node's lookup: `K/node_modules/D`, then the same one level up, down to the top. */
  const resolveFrom = (key: string, dependency: string): string | undefined => {
    for (let base = key; ;) {
      const candidate = `${base === '' ? '' : `${base}/`}node_modules/${dependency}`;
      const found = packages[candidate];
      if (isObject(found) && typeof found.version === 'string' && EXACT.test(found.version)) {
        return `${nameAt(candidate, found)}@${found.version}`;
      }
      if (base === '') {
        return undefined;
      }
      const parent = base.replace(/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/, '');
      base = parent === base ? '' : parent;
    }
  };
  const installed: Installed[] = [];
  for (const [key, entry] of Object.entries(packages)) {
    const at = key.lastIndexOf('node_modules/');
    if (at === -1 || !isObject(entry) || entry.link === true || typeof entry.version !== 'string') {
      continue; // The root project, workspace links, or a malformed entry.
    }
    const name = nameAt(key, entry);
    if (!EXACT.test(entry.version) || name === '') {
      continue;
    }
    const wanted = ['dependencies', 'optionalDependencies', 'peerDependencies'].flatMap(
      (section) => {
        const names = entry[section];
        return isObject(names) ? Object.keys(names) : [];
      },
    );
    installed.push({
      name,
      version: entry.version,
      topLevel: key === `node_modules/${name}`,
      line: lineOf(lines, (line) => line.includes(`${JSON.stringify(key)}:`)),
      deps: wanted
        .map((dependency) => resolveFrom(key, dependency))
        .filter((id): id is string => id !== undefined),
    });
  }
  return installed;
}

/** pnpm-lock.yaml, lockfileVersion 6 (`/name/1.0.0` or `/name@1.0.0` keys) or 9 (`name@1.0.0`). */
function fromPnpmLock(text: string): Installed[] {
  const document = parseDocument(text, { schema: 'core', merge: false, uniqueKeys: true });
  if (document.errors.length > 0) {
    return [];
  }
  let data: unknown;
  try {
    data = document.toJS({ maxAliasCount: 0 });
  } catch {
    return [];
  }
  if (!isObject(data) || !isObject(data.packages)) {
    return [];
  }
  // The root importer's direct dependencies and the version each resolved to. A lockfile can hold
  // several versions of one package; only the one the project itself resolved is direct.
  const direct = new Map<string, string | undefined>();
  const importer = isObject(data.importers) ? data.importers['.'] : undefined;
  for (const section of SECTIONS) {
    const entries = isObject(importer) ? importer[section] : undefined;
    if (isObject(entries)) {
      for (const [name, spec] of Object.entries(entries)) {
        // v6/v9: `{ specifier, version: '18.2.0(react@18.2.0)' }`; older: the version string itself.
        const resolved = isObject(spec) ? spec.version : spec;
        direct.set(name, typeof resolved === 'string' ? resolved.replace(/\(.*$/, '') : undefined);
      }
    }
  }
  // What each package depends on: `dependencies` of its `packages` entry (v6) or `snapshots` entry
  // (v9), as the name and the version it resolved to, without the peer suffix.
  const depsOf = new Map<string, string[]>();
  for (const table of [data.packages, data.snapshots]) {
    for (const [key, entry] of Object.entries(isObject(table) ? table : {})) {
      const parsed = parsePnpmKey(key);
      if (parsed === undefined || !isObject(entry)) {
        continue;
      }
      const id = `${parsed.name}@${parsed.version}`;
      for (const section of ['dependencies', 'optionalDependencies']) {
        const listed = entry[section];
        for (const [name, spec] of Object.entries(isObject(listed) ? listed : {})) {
          const version = typeof spec === 'string' ? spec.replace(/\(.*$/, '') : '';
          if (EXACT.test(version)) {
            depsOf.set(id, [...(depsOf.get(id) ?? []), `${name}@${version}`]);
          }
        }
      }
    }
  }
  const lines = text.split('\n');
  const installed: Installed[] = [];
  for (const key of Object.keys(data.packages)) {
    const parsed = parsePnpmKey(key);
    if (parsed === undefined) {
      continue;
    }
    installed.push({
      ...parsed,
      deps: depsOf.get(`${parsed.name}@${parsed.version}`) ?? [],
      // pnpm links each direct dependency, at the version the importer resolved, at the top level.
      // Without importer data, or without a resolved version, the name alone decides.
      topLevel:
        direct.size === 0 ||
        (direct.has(parsed.name) && [undefined, parsed.version].includes(direct.get(parsed.name))),
      line: lineOf(lines, (line) => {
        const trimmed = line.trim();
        return trimmed === `${key}:` || trimmed === `'${key}':` || trimmed === `"${key}":`;
      }),
    });
  }
  return installed;
}

function parsePnpmKey(key: string): { name: string; version: string } | undefined {
  // Drop pnpm's peer-dependency suffix, e.g. `react-dom@18.2.0(react@18.2.0)`.
  const plain = key.replace(/\(.*$/, '').replace(/^\//, '');
  const at = plain.lastIndexOf('@');
  const slash = plain.lastIndexOf('/');
  let name: string;
  let version: string;
  if (at > 0) {
    name = plain.slice(0, at);
    version = plain.slice(at + 1);
  } else if (slash > 0) {
    // v6 and older: `name/1.0.0` or `@scope/name/1.0.0`.
    name = plain.slice(0, slash);
    version = plain.slice(slash + 1);
  } else {
    return undefined;
  }
  return EXACT.test(version) && name !== '' ? { name, version } : undefined;
}

/** The 1-based line declaring `name` in package.json, inside a dependency section if possible. */
function declarationLine(lines: readonly string[], name: string): number {
  const declaration = new RegExp(`^\\s*${escapeRegExp(JSON.stringify(name))}\\s*:`);
  let inSection = false;
  let fallback = 0;
  for (const [index, line] of lines.entries()) {
    if (new RegExp(`^\\s*"(?:${SECTIONS.join('|')})"\\s*:`).test(line)) {
      inSection = true;
    } else if (/^\s*\}/.test(line)) {
      inSection = false;
    } else if (declaration.test(line)) {
      if (inSection) {
        return index + 1;
      }
      fallback ||= index + 1;
    }
  }
  return fallback || 1;
}

/** The file's text, or undefined when it can't be read, so one bad file doesn't stop the scan. */
async function readOrUndefined(repo: RepoReader, file: string): Promise<string | undefined> {
  try {
    return await repo.readText(file);
  } catch {
    return undefined;
  }
}

function lineOf(lines: readonly string[], matches: (line: string) => boolean): number {
  const index = lines.findIndex(matches);
  return index === -1 ? 1 : index + 1;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function baseName(file: string): string {
  return file.slice(file.lastIndexOf('/') + 1);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
