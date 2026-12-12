/** A PyPI package installed according to a lockfile. */
export interface LockedPackage {
  readonly name: string;
  readonly version: string;
  /** 1-based line of the package in the lockfile. */
  readonly line: number;
  /** The names of the packages it depends on, as the lockfile lists them. */
  readonly dependsOn: readonly string[];
  /** The lockfile's own word on it: only development groups use it (`true`) or a main one does. */
  readonly dev?: boolean;
}

/** A dependency the project declares itself, with the line that declares it. */
export interface DeclaredPackage {
  readonly name: string;
  readonly line: number;
  /** Declared for development only (a dev group, `dev-packages`), not for what ships. */
  readonly dev: boolean;
}

/** Sources that are not registry releases (an advisory can't name them). */
const NON_REGISTRY = /\b(?:git|directory|file|url|path|virtual|editable|workspace)\b/;

/**
 * `poetry.lock` or `uv.lock`: the `[[package]]` tables with a `name` and a `version`. Both are TOML;
 * only the flat `key = "value"` lines of a package table are read, so no TOML parser is needed and
 * nothing in the file is evaluated. A package from a git, directory, file, URL, or workspace source
 * (Poetry's `[package.source]`, uv's `source = { git = … }`) is skipped. A line that doesn't look
 * like a pair is ignored, so a damaged file yields fewer packages, never invented ones.
 */
export function readTomlLock(text: string): LockedPackage[] {
  const out: LockedPackage[] = [];
  let current:
    | {
        name?: string;
        version?: string;
        line: number;
        skip: boolean;
        dependsOn: string[];
        dev?: boolean;
      }
    | undefined;
  let inSource = false;
  let inDependencyTable = false;
  let inDependencyArray = false as boolean;
  const flush = () => {
    if (current?.name !== undefined && current.version !== undefined && !current.skip) {
      out.push({
        name: current.name,
        version: current.version,
        line: current.line,
        dependsOn: [...new Set(current.dependsOn)],
        ...(current.dev === undefined ? {} : { dev: current.dev }),
      });
    }
    current = undefined;
  };
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === '[[package]]') {
      flush();
      current = { line: index + 1, skip: false, dependsOn: [] };
      inSource = false;
      inDependencyTable = false;
      inDependencyArray = false;
      continue;
    }
    if (line.startsWith('[')) {
      // `[package.source]` (Poetry) belongs to the current package; any other table ends it
      // (`[package.dependencies]` and friends are the package's own sub-tables).
      inSource = line === '[package.source]';
      // Poetry lists a package's dependencies in a table of their own, one `name = spec` each.
      inDependencyTable = line === '[package.dependencies]';
      inDependencyArray = false;
      if (!line.startsWith('[package.') && !line.startsWith('[[package.')) {
        flush();
      }
      continue;
    }
    if (current === undefined) {
      continue;
    }
    if (inDependencyTable) {
      const key = /^"?([A-Za-z0-9][A-Za-z0-9._-]*)"?\s*=/.exec(line)?.[1];
      if (key !== undefined) {
        current.dependsOn.push(key);
      }
      continue;
    }
    // uv and PDM list them in an array: `dependencies = [{ name = "x" }, ...]` or `["x>=1", ...]`,
    // possibly over several lines.
    if (inDependencyArray || /^dependencies\s*=\s*\[/.test(line)) {
      const opening = !inDependencyArray;
      for (const name of dependencyNames(line)) {
        current.dependsOn.push(name);
      }
      // The opening line closes the array when it ends with `]`; a later line when it starts with
      // one (an entry such as `{ name = "x", extra = ["y"] },` has brackets of its own).
      inDependencyArray = opening ? !/\]\s*$/.test(line) : !line.startsWith(']');
      continue;
    }
    // Poetry 2 and PDM name the groups a package belongs to; Poetry 1 has a single category.
    const groups = /^groups\s*=\s*\[(.*)\]/.exec(line)?.[1];
    if (groups !== undefined) {
      current.dev = !/"(?:main|default)"/.test(groups);
      continue;
    }
    const category = /^category\s*=\s*"([^"]*)"/.exec(line)?.[1];
    if (category !== undefined) {
      current.dev = category === 'dev';
      continue;
    }
    if (inSource) {
      const type = /^type\s*=\s*"([^"]*)"/.exec(line)?.[1];
      if (type !== undefined && NON_REGISTRY.test(type)) {
        current.skip = true;
      }
      continue;
    }
    // PDM marks git, path, and editable packages with keys of the package table itself.
    if (/^(?:git|path)\s*=/.test(line) || /^editable\s*=\s*true\b/.test(line)) {
      current.skip = true;
      continue;
    }
    const pair = /^(name|version|source)\s*=\s*(.+)$/.exec(line);
    if (pair?.[1] === undefined || pair[2] === undefined) {
      continue;
    }
    const value = /^"([^"]*)"$/.exec(pair[2].trim())?.[1];
    if (pair[1] === 'source' && NON_REGISTRY.test(pair[2]) && !/\bregistry\b/.test(pair[2])) {
      current.skip = true;
    } else if (pair[1] === 'name' && value !== undefined && current.name === undefined) {
      current.name = value;
    } else if (pair[1] === 'version' && value !== undefined && current.version === undefined) {
      current.version = value;
    }
  }
  flush();
  return out;
}

/** The package names on one line of a dependency array: `{ name = "x", … }` (uv) or `"x>=1"` (PDM). */
function dependencyNames(line: string): string[] {
  const named = [...line.matchAll(/\{\s*name\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
  const names = line.includes('name =')
    ? named
    : [
        ...line.replace(/^dependencies\s*=\s*\[/, '').matchAll(/"([A-Za-z0-9][A-Za-z0-9._-]*)/g),
      ].map((m) => m[1]);
  return names.filter((name): name is string => name !== undefined);
}

/** `Pipfile.lock` (JSON): pinned `==` versions of `default` and `develop`, without git/path entries. */
export function readPipfileLock(text: string): LockedPackage[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof data !== 'object' || data === null) {
    return [];
  }
  const lines = text.split(/\r?\n/);
  const out: LockedPackage[] = [];
  for (const section of ['default', 'develop'] as const) {
    const packages = (data as Record<string, unknown>)[section];
    if (typeof packages !== 'object' || packages === null) {
      continue;
    }
    for (const [name, entry] of Object.entries(packages)) {
      if (typeof entry !== 'object' || entry === null) {
        continue;
      }
      const { version, git, path, file, editable } = entry as Record<string, unknown>;
      const pin = typeof version === 'string' ? /^===?([^\s=,*]+)$/.exec(version)?.[1] : undefined;
      if (pin === undefined || [git, path, file, editable].some((x) => x !== undefined)) {
        continue;
      }
      const at = lines.findIndex((l) => l.trim().startsWith(`${JSON.stringify(name)}:`));
      out.push({
        name,
        version: pin,
        line: at === -1 ? 1 : at + 1,
        dependsOn: [],
        dev: section === 'develop',
      });
    }
  }
  return out;
}

/** The name in a requirement string such as `requests[security]>=2.0; python_version>"3"`. */
function requirementName(requirement: string): string | undefined {
  return /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(requirement)?.[1];
}

/**
 * The dependencies a `pyproject.toml` declares: PEP 621 (`[project]` `dependencies`, optional
 * dependencies, `[dependency-groups]`, `[tool.uv]` dev dependencies) and Poetry
 * (`[tool.poetry.dependencies]`, groups, dev-dependencies). Line-based, like the lockfiles.
 */
export function readPyproject(text: string): DeclaredPackage[] {
  const out: DeclaredPackage[] = [];
  let section = '';
  let inArray = false;
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header?.[1] !== undefined) {
      section = header[1].trim();
      inArray = false;
      continue;
    }
    const poetry = /^tool\.poetry\.(?:dependencies|dev-dependencies|group\.[^.]+\.dependencies)$/;
    const poetryDev = /^tool\.poetry\.(?:dev-dependencies|group\.(?!main\.)[^.]+\.dependencies)$/;
    const dev = section === 'dependency-groups' || section === 'tool.uv';
    if (poetry.test(section)) {
      const key = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/.exec(line)?.[1];
      if (key !== undefined && key.toLowerCase() !== 'python') {
        out.push({ name: key, line: index + 1, dev: poetryDev.test(section) });
      }
      continue;
    }
    const lists =
      section === 'project' ||
      section === 'project.optional-dependencies' ||
      section === 'dependency-groups' ||
      section === 'tool.uv';
    if (!lists) {
      continue;
    }
    const opens = /^(?:dependencies|dev-dependencies|[A-Za-z0-9_-]+)\s*=\s*\[(.*)$/.exec(line);
    const wanted = section !== 'project' || /^dependencies\s*=/.test(line) || inArray;
    if (
      opens !== null &&
      wanted &&
      (section !== 'tool.uv' || line.startsWith('dev-dependencies'))
    ) {
      inArray = !(opens[1] ?? '').includes(']');
      for (const quoted of (opens[1] ?? '').matchAll(/"([^"]+)"/g)) {
        const name = quoted[1] === undefined ? undefined : requirementName(quoted[1]);
        if (name !== undefined) {
          out.push({ name, line: index + 1, dev });
        }
      }
      continue;
    }
    if (inArray) {
      for (const quoted of line.matchAll(/"([^"]+)"/g)) {
        const name = quoted[1] === undefined ? undefined : requirementName(quoted[1]);
        if (name !== undefined) {
          out.push({ name, line: index + 1, dev });
        }
      }
      if (line.includes(']')) {
        inArray = false;
      }
    }
  }
  return out;
}

/** The dependencies a `Pipfile` declares (`[packages]` and `[dev-packages]`). */
export function readPipfile(text: string): DeclaredPackage[] {
  const out: DeclaredPackage[] = [];
  let section = '';
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header?.[1] !== undefined) {
      section = header[1].trim();
      continue;
    }
    if (section === 'packages' || section === 'dev-packages') {
      const key = /^"?([A-Za-z0-9][A-Za-z0-9._-]*)"?\s*=/.exec(line)?.[1];
      if (key !== undefined) {
        out.push({ name: key, line: index + 1, dev: section === 'dev-packages' });
      }
    }
  }
  return out;
}
