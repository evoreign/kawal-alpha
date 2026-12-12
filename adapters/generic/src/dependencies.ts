import { traceDependencies } from '@kawal/adapter-sdk';
import type { DependencyProvider, RepoReader, ResolvedDependency } from '@kawal/adapter-sdk';
import { compareStrings } from '@kawal/core';

import { compareGoVersions } from './go-version.ts';
import { comparePep440, normalizePypiName } from './pep440.ts';
import { readPipfile, readPipfileLock, readPyproject, readTomlLock } from './python-locks.ts';
import type { DeclaredPackage, LockedPackage } from './python-locks.ts';

/**
 * `name==version` or `name===version`, with optional extras and an environment marker. A `*` in the
 * version (`==1.4.*`) is a PEP 440 prefix match, a range, so it doesn't count as a pin.
 */
const PINNED = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*===?\s*([^\s;,*]+)\s*(?:;.*)?$/;
/** A per-requirement option such as `--hash=sha256:…` (pip-compile and uv `--generate-hashes`). */
const OPTION = /\s+--[a-z][\w-]*(?:=\S+|\s+(?!-)\S+)?/gi;
/** The files each dependency file needs beside it to be resolved. */
const PARTNERS = new Map<string, readonly string[]>([
  ['poetry.lock', ['pyproject.toml']],
  ['uv.lock', ['pyproject.toml']],
  ['pdm.lock', ['pyproject.toml']],
  ['pyproject.toml', ['pdm.lock', 'poetry.lock', 'uv.lock']],
  ['Pipfile.lock', ['Pipfile']],
  ['Pipfile', ['Pipfile.lock']],
  ['go.sum', ['go.mod']],
]);
const GO_REQUIRE = /^([^\s]+)\s+(v[^\s]+)\s*(\/\/.*)?$/;

/**
 * PyPI and Go dependencies (FR-SCA-01):
 * - `requirements*.txt`: exact pins (`==`, `===`); ranges, includes, editable installs, and URLs are
 *   skipped because they don't say which version is installed.
 * - `poetry.lock`, `uv.lock`, `Pipfile.lock`: the locked registry releases (git, path, URL and
 *   workspace sources are skipped). A package is direct when the `pyproject.toml` (or `Pipfile`)
 *   beside the lockfile declares it, and then points at that line; the rest are transitive.
 * - `go.mod`: every `require`, single-line or block; `// indirect` marks a transitive module.
 *   Versions lose the leading `v`, as in OSV's Go records.
 * Files are untrusted: lines that don't match are skipped, and a file that can't be read (too large,
 * unreadable) contributes nothing rather than a guess.
 */
export const genericDependencies: DependencyProvider = {
  async resolve(repo) {
    const out: ResolvedDependency[] = [];
    for (const file of repo.files) {
      const name = baseName(file);
      if (/^requirements[\w.-]*\.txt$/i.test(name)) {
        out.push(...fromRequirements(file, await readOrSkip(repo, file)));
      } else if (
        name === 'poetry.lock' ||
        name === 'uv.lock' ||
        name === 'pdm.lock' ||
        name === 'Pipfile.lock'
      ) {
        out.push(...(await fromPythonLock(repo, file, name)));
      } else if (name === 'go.mod') {
        out.push(...fromGoMod(file, await readOrSkip(repo, file)));
      }
    }
    return out.toSorted(
      (a, b) =>
        compareStrings(a.ecosystem, b.ecosystem) ||
        compareStrings(a.name, b.name) ||
        compareStrings(a.version, b.version) ||
        compareStrings(a.location.file, b.location.file) ||
        a.location.startLine - b.location.startLine,
    );
  },
  // A lockfile names direct dependencies through its manifest, and a manifest is resolved through
  // its lockfile; go.sum is checked through go.mod.
  companions(changed, all) {
    const changedSet = new Set(changed);
    const wanted = new Set<string>();
    for (const file of changed) {
      const name = baseName(file);
      const dir = file.slice(0, file.length - name.length);
      for (const partner of PARTNERS.get(name) ?? []) {
        wanted.add(`${dir}${partner}`);
      }
    }
    return all.filter((file) => wanted.has(file) && !changedSet.has(file)).toSorted(compareStrings);
  },
  // OSV's ECOSYSTEM ranges for Go are SemVer ranges; PyPI's are PEP 440.
  versionOrder: (ecosystem) =>
    ecosystem === 'pypi' ? comparePep440 : ecosystem === 'go' ? compareGoVersions : undefined,
  normalizeName: (ecosystem, name) => (ecosystem === 'pypi' ? normalizePypiName(name) : name),
};

function fromRequirements(file: string, text: string): ResolvedDependency[] {
  const out: ResolvedDependency[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    // A comment starts at "#" at the line start or after whitespace (URLs can contain "#"). A
    // trailing line continuation and per-requirement options (`--hash`) are dropped too, so
    // hash-pinned files still count; a continued line that starts with `--hash` is skipped below.
    const line = raw
      .replace(/(^|\s)#.*$/, '')
      .replace(/\s*\\$/, '')
      .replace(OPTION, '')
      .trim();
    if (line === '' || line.startsWith('-')) {
      continue;
    }
    const match = PINNED.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) {
      continue;
    }
    out.push(dependency('pypi', match[1], match[2], true, file, index + 1));
  }
  return out;
}

/** A Python lockfile, with the declarations next to it deciding which packages are direct. */
async function fromPythonLock(
  repo: RepoReader,
  file: string,
  name: string,
): Promise<ResolvedDependency[]> {
  const text = await readOrSkip(repo, file);
  const locked: LockedPackage[] =
    name === 'Pipfile.lock' ? readPipfileLock(text) : readTomlLock(text);
  const dir = file.slice(0, file.length - name.length);
  const manifest = name === 'Pipfile.lock' ? `${dir}Pipfile` : `${dir}pyproject.toml`;
  const manifestText = repo.files.includes(manifest) ? await readOrSkip(repo, manifest) : '';
  const declared: DeclaredPackage[] =
    name === 'Pipfile.lock' ? readPipfile(manifestText) : readPyproject(manifestText);
  const lines = new Map<string, number>();
  const devOnly = new Map<string, boolean>();
  for (const entry of declared) {
    const key = normalizePypiName(entry.name);
    if (!lines.has(key)) {
      lines.set(key, entry.line);
    }
    // Declared for production anywhere means production.
    devOnly.set(key, (devOnly.get(key) ?? true) && entry.dev);
  }
  // Why each package is installed: the shortest chain from a declared one.
  const idOf = (pkg: LockedPackage) => `${normalizePypiName(pkg.name)}@${pkg.version}`;
  const idsByName = new Map<string, string[]>();
  for (const pkg of locked) {
    const key = normalizePypiName(pkg.name);
    idsByName.set(key, [...(idsByName.get(key) ?? []), idOf(pkg)]);
  }
  const traces = traceDependencies({
    edges: new Map(
      locked.map((pkg) => [
        idOf(pkg),
        pkg.dependsOn.flatMap((name) => idsByName.get(normalizePypiName(name)) ?? []),
      ]),
    ),
    prodRoots: locked.filter((pkg) => devOnly.get(normalizePypiName(pkg.name)) === false).map(idOf),
    devRoots: locked.filter((pkg) => devOnly.get(normalizePypiName(pkg.name)) === true).map(idOf),
    nameOf: (id) => id.slice(0, id.lastIndexOf('@')),
  });
  return locked.map((pkg) => {
    const declaredAt = lines.get(normalizePypiName(pkg.name));
    const found =
      declaredAt === undefined
        ? dependency('pypi', pkg.name, pkg.version, false, file, pkg.line)
        : dependency('pypi', pkg.name, pkg.version, true, manifest, declaredAt);
    const trace = traces.get(idOf(pkg));
    // The lockfile's own word on the groups wins over the walk from the declarations.
    const scope = pkg.dev === undefined ? trace?.scope : pkg.dev ? 'dev' : 'prod';
    return {
      ...found,
      ...(scope === undefined ? {} : { scope }),
      ...(trace === undefined ? {} : { via: trace.via }),
    };
  });
}

function fromGoMod(file: string, text: string): ResolvedDependency[] {
  const out: ResolvedDependency[] = [];
  let inBlock = false;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    let requirement: string | undefined;
    if (inBlock) {
      if (line === ')') {
        inBlock = false;
        continue;
      }
      requirement = line;
    } else if (/^require\s*\($/.test(line)) {
      inBlock = true;
      continue;
    } else if (line.startsWith('require ')) {
      requirement = line.slice('require '.length).trim();
    }
    const match = requirement === undefined ? null : GO_REQUIRE.exec(requirement);
    if (match?.[1] === undefined || match[2] === undefined) {
      continue;
    }
    const indirect = /\/\/\s*indirect\b/.test(match[3] ?? '');
    out.push(dependency('go', match[1], match[2].slice(1), !indirect, file, index + 1));
  }
  return out;
}

function dependency(
  ecosystem: string,
  name: string,
  version: string,
  direct: boolean,
  file: string,
  line: number,
): ResolvedDependency {
  return { ecosystem, name, version, direct, location: { file, startLine: line, endLine: line } };
}

/** The file's text, or '' when it can't be read, so one bad file doesn't stop the scan. */
async function readOrSkip(repo: RepoReader, file: string): Promise<string> {
  try {
    return await repo.readText(file);
  } catch {
    return '';
  }
}

function baseName(file: string): string {
  return file.slice(file.lastIndexOf('/') + 1);
}
