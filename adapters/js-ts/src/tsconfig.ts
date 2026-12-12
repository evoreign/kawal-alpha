import { directoryOf, fileFor, joinPath } from './workspace.ts';
import type { AliasResolver } from './workspace.ts';

/** A tsconfig bigger than this is ignored: it comes from the repository under analysis. */
const MAX_TSCONFIG_BYTES = 256 * 1024;

/** At most this many `paths` patterns, and this many targets per pattern, are kept. */
const MAX_PATTERNS = 200;
const MAX_TARGETS = 8;

/** A pattern or target longer than this (characters) is dropped. */
const MAX_PATTERN_CHARS = 256;
const MAX_TARGET_CHARS = 512;

/** A specifier longer than this is never matched against patterns. */
const MAX_SPECIFIER_CHARS = 1_024;

/** How many `extends` hops are followed, and how many bases one tsconfig may list. */
export const MAX_EXTENDS_DEPTH = 5;
const MAX_EXTENDS = 4;

/** At most this many tsconfig files are considered per repository. */
export const MAX_CONFIGS = 500;

/**
 * What one tsconfig.json (or jsconfig.json) says about module resolution (FR-REACH-01). It is read
 * as plain data (`paths`, `baseUrl`, a relative `extends`): nothing in it configures or is given to
 * any tool. Cached per file, so it holds nothing that depends on another file; `extends` is
 * followed at link time.
 */
export interface TsconfigInfo {
  /** The tsconfig path. */
  readonly file: string;
  /** Relative `extends` specifiers as written (an array form is kept in order). */
  readonly extends: readonly string[];
  /** `compilerOptions.baseUrl` as written. */
  readonly baseUrl?: string;
  /** `compilerOptions.paths` in written order: the pattern and its targets. */
  readonly paths?: readonly (readonly [string, readonly string[]])[];
  /** `paths` went over a bound (patterns, targets, lengths): this config gives no aliases, and none to what extends it. */
  readonly unusable?: true;
}

/** The end of the string literal that starts at `start` (index of its closing quote, or the text end). */
function stringEnd(text: string, start: number): number {
  let j = start + 1;
  while (j < text.length && text[j] !== '"') {
    j += text[j] === '\\' ? 2 : 1;
  }
  return Math.min(j, text.length - 1);
}

/**
 * JSON with comments and trailing commas (what tsconfig allows) as plain JSON. Comments become
 * blanks, a comma before `}` or `]` is dropped, strings are left alone. Linear in the text.
 */
export function stripJsonc(text: string): string {
  const out: string[] = [];
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < n) {
    const c = text.charAt(i);
    if (c === '"') {
      const end = stringEnd(text, i);
      out.push(text.slice(i, end + 1));
      i = end + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') {
        i += 1;
      }
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      out.push(' ');
    } else {
      out.push(c);
      i += 1;
    }
  }
  // Trailing commas, over the comment-free text.
  const clean = out.join('');
  const result: string[] = [];
  let k = 0;
  while (k < clean.length) {
    const c = clean.charAt(k);
    if (c === '"') {
      const end = stringEnd(clean, k);
      result.push(clean.slice(k, end + 1));
      k = end + 1;
    } else if (c === ',') {
      let j = k + 1;
      while (j < clean.length && /\s/.test(clean.charAt(j))) {
        j += 1;
      }
      if (clean[j] !== '}' && clean[j] !== ']') {
        result.push(c);
      }
      k += 1;
    } else {
      result.push(c);
      k += 1;
    }
  }
  return result.join('');
}

/** Backslashes (Windows-written configs) as forward slashes. */
const slashes = (text: string): string => text.replaceAll('\\', '/');

/** A path that is not relative to the repository: `/x`, `C:x`. It is never followed. */
const isAbsolute = (text: string): boolean => text.startsWith('/') || /^[A-Za-z]:/.test(text);

/**
 * The repository files an `extends` of `file` may name, best first: the path itself, with `.json`,
 * or a folder's `tsconfig.json`.
 */
export function extendsCandidates(file: string, spec: string): string[] {
  const target = joinPath(directoryOf(file), spec);
  return target === undefined ? [] : [target, `${target}.json`, `${target}/tsconfig.json`];
}

/** The module-resolution settings of a tsconfig, or an `unusable` entry when the text is too big or not a JSON object. */
export function describeTsconfig(file: string, source: string): TsconfigInfo | undefined {
  // A config that cannot be read still governs its folder, with no aliases (fail closed).
  const unreadable: TsconfigInfo = { file, extends: [], unusable: true };
  if (Buffer.byteLength(source) > MAX_TSCONFIG_BYTES) {
    return unreadable;
  }
  let json: unknown;
  try {
    json = JSON.parse(stripJsonc(source));
  } catch {
    return unreadable;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return unreadable;
  }
  const record = json as Record<string, unknown>;
  const extendsField = record.extends;
  const bases = (Array.isArray(extendsField) ? extendsField : [extendsField])
    .filter((value): value is string => typeof value === 'string')
    .map(slashes)
    .filter((value) => value.startsWith('.') && !isAbsolute(value))
    .slice(0, MAX_EXTENDS);
  const options = record.compilerOptions;
  const compiler =
    typeof options === 'object' && options !== null && !Array.isArray(options)
      ? (options as Record<string, unknown>)
      : {};
  const rawBase = typeof compiler.baseUrl === 'string' ? slashes(compiler.baseUrl) : undefined;
  const baseUrl = rawBase !== undefined && !isAbsolute(rawBase) ? rawBase : undefined;
  const rawPaths = compiler.paths;
  let paths: [string, string[]][] | undefined;
  // A config whose `paths` exceed a bound would lose patterns or targets, and a shorter pattern
  // could then win wrongly: it gives no aliases at all (fail closed).
  let unusable = false;
  if (typeof rawPaths === 'object' && rawPaths !== null && !Array.isArray(rawPaths)) {
    paths = [];
    const entries = Object.entries(rawPaths as Record<string, unknown>);
    unusable = entries.length > MAX_PATTERNS;
    for (const [pattern, targets] of unusable ? [] : entries) {
      if (pattern.length > MAX_PATTERN_CHARS) {
        unusable = true;
        break;
      }
      if (pattern.split('*').length > 2 || !Array.isArray(targets)) {
        continue;
      }
      if (targets.length > MAX_TARGETS) {
        unusable = true;
        break;
      }
      const strings = targets.filter((target): target is string => typeof target === 'string');
      if (strings.some((target) => target.length > MAX_TARGET_CHARS)) {
        unusable = true;
        break;
      }
      const kept = strings
        .map(slashes)
        .filter((target) => target.split('*').length <= 2 && !isAbsolute(target));
      paths.push([pattern, kept]);
    }
  }
  if (unusable) {
    return { file, extends: bases, unusable: true };
  }
  return {
    file,
    extends: bases,
    ...(baseUrl !== undefined && baseUrl.length <= MAX_TARGET_CHARS ? { baseUrl } : {}),
    ...(paths === undefined ? {} : { paths }),
  };
}

/** Whether a file name is a tsconfig this adapter reads as data. */
export function isTsconfigName(name: string): boolean {
  return name === 'tsconfig.json' || name === 'jsconfig.json' || /^tsconfig\..+\.json$/.test(name);
}

interface Effective {
  /** The folder `baseUrl` names, as a repository path. */
  readonly baseUrl?: string;
  readonly unusable?: true;
  readonly paths?: { readonly base: string; readonly entries: NonNullable<TsconfigInfo['paths']> };
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Lower number is read first within one folder: `tsconfig.json`, `jsconfig.json`, then the rest. */
function priority(file: string): number {
  const name = file.slice(file.lastIndexOf('/') + 1);
  return name === 'tsconfig.json' ? 0 : name === 'jsconfig.json' ? 1 : 2;
}

/**
 * Resolves an import specifier the way TypeScript does with `paths` and `baseUrl`: the nearest
 * folder at or above the importing file that has a tsconfig decides (its `extends` chain is
 * followed inside the repository only); an exact key comes before patterns, then the pattern with
 * the longest prefix before `*`; targets are tried in order and mapped to a repository file
 * (extensions, `index`, `.js` to `.ts`); `baseUrl` is tried last. Nothing is guessed: no file, no
 * result.
 */
export function createAliasResolver(
  configs: readonly TsconfigInfo[],
  known: { has(path: string): boolean },
  overCap = false,
): AliasResolver | undefined {
  // Over the cap the nearer config could be the one dropped: resolve nothing (fail closed).
  if (overCap || configs.length === 0 || configs.length > MAX_CONFIGS) {
    return undefined;
  }
  const byFile = new Map<string, TsconfigInfo>();
  for (const info of configs.toSorted((a, b) => byCodeUnit(a.file, b.file))) {
    byFile.set(info.file, info);
  }
  // Like TypeScript: `tsconfig.json` governs a folder, else `jsconfig.json`; any other file counts
  // only as an `extends` target.
  const governing = new Map<string, TsconfigInfo>();
  for (const info of byFile.values()) {
    const dir = directoryOf(info.file);
    const rank = priority(info.file);
    const current = governing.get(dir);
    if (rank < 2 && (current === undefined || rank < priority(current.file))) {
      governing.set(dir, info);
    }
  }

  const parentOf = (spec: string, from: string): string | undefined =>
    extendsCandidates(from, spec).find((candidate) => byFile.has(candidate));
  // Memoized by file and depth; a result that met a cycle depends on the path taken, so it is not.
  const memo = new Map<string, { effective: Effective; cyclic: boolean }>();
  const effective = (
    file: string,
    depth: number,
    chain: readonly string[],
  ): { effective: Effective; cyclic: boolean } => {
    const info = byFile.get(file);
    if (info === undefined || depth > MAX_EXTENDS_DEPTH) {
      return { effective: {}, cyclic: false };
    }
    if (chain.includes(file)) {
      return { effective: {}, cyclic: true };
    }
    const key = `${file}:${depth}`;
    const cached = memo.get(key);
    if (cached !== undefined) {
      return cached;
    }
    // Later bases override earlier ones; the file's own settings override all of them.
    let baseUrl: string | undefined;
    let paths: Effective['paths'];
    let cyclic = false;
    let broken = info.unusable === true;
    for (const spec of info.extends) {
      const parent = parentOf(spec, file);
      if (parent !== undefined) {
        const inherited = effective(parent, depth + 1, [...chain, file]);
        cyclic ||= inherited.cyclic;
        broken ||= inherited.effective.unusable === true;
        baseUrl = inherited.effective.baseUrl ?? baseUrl;
        paths = inherited.effective.paths ?? paths;
      }
    }
    const dir = directoryOf(file);
    if (info.baseUrl !== undefined) {
      baseUrl = joinPath(dir, info.baseUrl) ?? baseUrl;
    }
    if (info.paths !== undefined) {
      paths = { base: dir, entries: info.paths };
    }
    const result = {
      effective: {
        ...(broken ? { unusable: true as const } : {}),
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(paths === undefined ? {} : { paths }),
      },
      cyclic,
    };
    if (!cyclic) {
      memo.set(key, result);
    }
    return result;
  };

  const chosen = new Map<string, Effective | null>();
  const configFor = (dir: string): Effective | null => {
    const known = chosen.get(dir);
    if (known !== undefined) {
      return known;
    }
    let found: Effective | null = null;
    for (let at = dir; ; at = directoryOf(at)) {
      const config = governing.get(at);
      if (config !== undefined) {
        // The nearest folder with a tsconfig decides, even when it has no aliases.
        const e = effective(config.file, 0, []).effective;
        found =
          e.unusable !== true && (e.baseUrl !== undefined || e.paths !== undefined) ? e : null;
        break;
      }
      if (at === '') {
        break;
      }
    }
    chosen.set(dir, found);
    return found;
  };

  return (fromFile, specifier) => {
    if (
      specifier.length > MAX_SPECIFIER_CHARS ||
      specifier.includes('\0') ||
      specifier.split('/').includes('..')
    ) {
      return undefined;
    }
    const config = configFor(directoryOf(fromFile));
    if (config === null) {
      return undefined;
    }
    if (config.paths !== undefined) {
      const root = config.baseUrl ?? config.paths.base;
      const hit = matchPaths(config.paths.entries, specifier);
      for (const target of hit?.targets ?? []) {
        const file = fileFor(root, target.replace('*', hit?.star ?? ''), known, false);
        if (file !== undefined) {
          return file;
        }
      }
    }
    return config.baseUrl === undefined
      ? undefined
      : fileFor(config.baseUrl, specifier, known, false);
  };
}

/** The `paths` entry for a specifier: an exact key, else the pattern with the longest prefix before `*`. */
function matchPaths(
  entries: NonNullable<TsconfigInfo['paths']>,
  specifier: string,
): { targets: readonly string[]; star: string } | undefined {
  let best: { targets: readonly string[]; star: string; prefix: number } | undefined;
  for (const [key, targets] of entries) {
    const star = key.indexOf('*');
    if (star < 0) {
      if (key === specifier) {
        return { targets, star: '' };
      }
      continue;
    }
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix) &&
      (best === undefined || prefix.length > best.prefix)
    ) {
      best = {
        targets,
        star: specifier.slice(prefix.length, specifier.length - suffix.length),
        prefix: prefix.length,
      };
    }
  }
  return best;
}
