import type { CoverageDeclaration, Detection, Provider, SliceInput } from '@kawal/core';
import type { StructureCache } from './structure-cache.ts';

/**
 * The adapter protocol version this SDK speaks (`schemas/adapter-protocol.schema.json`). Bump
 * MINOR for additions (a new optional method or field) and MAJOR for anything else.
 */
export const PROTOCOL_VERSION = '1.0';

/** What an adapter sees of the repository snapshot. Grows (file contents, manifests) as needed. */
export interface RepoView {
  /** Every file in the snapshot, as repository-relative POSIX paths. */
  readonly files: readonly string[];
}

/**
 * One language adapter (ARCHITECTURE §7.1). The core reaches language specifics only through this
 * interface (FR-LANG-01). Methods are async so an out-of-process adapter, reached over JSON-RPC,
 * fits the same shape as an in-process one. M0 defines detection and normalization; the optional
 * providers (dependencies, call graph, taint, ...) are added by the milestones that need them.
 */
export interface LanguageAdapter {
  /** Kebab-case, e.g. `js-ts`. */
  readonly id: string;
  readonly version: string;
  readonly protocolVersion: string;
  /** Which providers are implemented. Always includes `normalizer`. */
  coverage(): CoverageDeclaration;
  /** Files and ecosystems this adapter owns. Both lists sorted and free of duplicates. */
  detect(repo: RepoView): Promise<Detection>;
  /** Canonical text of a slice for fingerprints (ARCHITECTURE §4.4). Rejects an invalid range. */
  normalizeSlice(input: SliceInput): Promise<string>;
  /** Manifests and lockfiles → resolved packages (ARCHITECTURE §7.1). Declared as `dependencies`. */
  readonly dependencies?: DependencyProvider;
  /** Web routes and the guards on them. Declared as `frameworks`. */
  readonly frameworks?: FrameworkProvider;
  /** Functions and the calls between them. Declared as `callGraph`. */
  readonly callGraph?: CallGraphProvider;
}

/** A repository snapshot an adapter may read. Paths are repository-relative POSIX paths. */
export interface RepoReader extends RepoView {
  /** UTF-8 text of a file in `files`. Rejects for anything else. */
  readText(path: string): Promise<string>;
  /**
   * Where the routes and call graph providers keep what they extract from one file, so a file that
   * did not change is not parsed again (ADR-019). Absent: every file is parsed.
   */
  readonly structureCache?: StructureCache;
  /**
   * An ID that changes whenever the content of `path` does (a git blob ID), when the caller has
   * one, so an unchanged file need not be read to be found in the structure cache.
   */
  contentId?(path: string): string | undefined;
}

/** One installed package version, and where the repository declares it. */
export interface ResolvedDependency {
  /** Kawal's ecosystem ID (ARCHITECTURE §4.1), e.g. `npm`. */
  readonly ecosystem: string;
  readonly name: string;
  /** The exact installed version, never a range. */
  readonly version: string;
  /** Declared by the project itself, rather than pulled in by another package. */
  readonly direct: boolean;
  /**
   * `dev` when only development dependencies lead to it (never shipped), `prod` otherwise. Absent
   * when the lockfile doesn't say how it is pulled in.
   */
  readonly scope?: 'prod' | 'dev';
  /** Names from the declared dependency to this package (`webpack`, `ws`), when known. */
  readonly via?: readonly string[];
  /** The manifest line for a direct dependency; otherwise the lockfile entry. */
  readonly location: {
    readonly file: string;
    readonly startLine: number;
    readonly endLine: number;
  };
}

/** Orders two versions of one ecosystem; undefined when either can't be parsed. */
export type VersionOrder = (a: string, b: string) => number | undefined;

/**
 * Resolves the packages a repository installs (FR-SCA-01). Only exact versions from lockfiles or
 * exact pins count: a range like `^4.17.0` doesn't say what is installed, so it is skipped rather
 * than guessed. In-process only for now; the protocol method comes with the first out-of-process
 * adapter that needs it.
 */
export interface DependencyProvider {
  resolve(repo: RepoReader): Promise<readonly ResolvedDependency[]>;
  /**
   * For a scan of a change (FR-SCA-04): the unchanged files of `all` that resolving the projects
   * touched by `changed` also needs, such as the manifest beside a changed lockfile. Without them a
   * change to a lockfile alone resolves nothing. Omitted when the changed files are enough.
   */
  companions?(changed: readonly string[], all: readonly string[]): readonly string[];
  /**
   * The version order for advisory ranges of type `ECOSYSTEM` (e.g. PEP 440 for PyPI). Omitted
   * when the ecosystem's advisories use SemVer ranges.
   */
  versionOrder?(ecosystem: string): VersionOrder | undefined;
  /** The ecosystem's package-name rule (e.g. PEP 503), applied to both sides of a lookup. */
  normalizeName?(ecosystem: string, name: string): string;
}

/**
 * One web route a framework registers (FR-AUTH-01): an Express `router.get(path, ...)` call or a
 * NestJS controller method.
 */
export interface Route {
  readonly framework: string;
  /** Upper-case HTTP method, or `ALL`. */
  readonly method: string;
  /** The route's own path as written, e.g. `/users/:id` or `:id` (NestJS joins it to the controller's). */
  readonly path: string;
  readonly file: string;
  /** First line of the registration: the call, or the first decorator. */
  readonly startLine: number;
  readonly endLine: number;
  /**
   * The router or controller the route belongs to, unique in the repository (file plus name). Guards
   * are compared between routes of one group.
   */
  readonly group: string;
  /**
   * Guards that apply to the route, as written: Express middleware that looks like an access
   * check (`requireAuth`, `requireRole('admin')`), a `router.use(...)` of one registered before the
   * route, and NestJS `@UseGuards(...)` or `@Roles(...)` on the class or method. Sorted, unique.
   */
  readonly guards: readonly string[];
  /** Marked open on purpose, e.g. NestJS `@Public()`. */
  readonly public: boolean;
  /**
   * The handler as written when the route names one (`thumbnail`, `s.list`, `api.List`), for
   * languages where it is not the code under the registration (Go). Absent for an inline handler.
   */
  readonly handler?: string;
}

/** Extracts the routes of the frameworks an adapter knows (FR-AUTH-01). In-process only for now. */
export interface FrameworkProvider {
  routes(repo: RepoReader): Promise<readonly Route[]>;
}

/** One function or method of the repository. */
export interface FunctionFact {
  /** Unique in the repository: file, line and column of its start. */
  readonly id: string;
  readonly file: string;
  /** As written, `Class.method` for a method, `(anonymous)` for a function with no name. */
  readonly name: string;
  readonly startLine: number;
  readonly endLine: number;
  /** The names of its parameters in order, `''` for one that is not a plain name (a pattern). */
  readonly params?: readonly string[];
}

/** The function a web route runs, with how the route is guarded. */
export interface EntryPoint {
  readonly function: string;
  readonly method: string;
  readonly path: string;
  readonly guards: readonly string[];
  readonly public: boolean;
}

/** A call from a function of the repository into a package it imports (`_.template(...)`). */
export interface ExternalCall {
  readonly from: string;
  /** The package as imported, without a subpath: `lodash`, `@scope/pkg`, `yaml`. */
  readonly module: string;
  /** The function or class used: `template`, or `default` for the package itself. */
  readonly symbol: string;
}

/**
 * Who calls whom (FR-REACH-01). An edge is a call that does happen; a missing edge means unknown,
 * not "no call": only calls resolved without type information are included.
 */
export interface CallGraph {
  readonly functions: readonly FunctionFact[];
  /** Caller to callee function IDs, sorted and unique. */
  readonly calls: readonly { readonly from: string; readonly to: string }[];
  readonly entries: readonly EntryPoint[];
  /** Calls into packages, sorted and unique: what the application uses of its dependencies. */
  readonly externals?: readonly ExternalCall[];
}

/** Builds the call graph of the files an adapter owns. In-process only for now. */
export interface CallGraphProvider {
  build(repo: RepoReader, routes: readonly Route[]): Promise<CallGraph>;
}

/** Coverage tier an adapter claims from its providers (ARCHITECTURE §7.2), before certification. */
export type CoverageTier = 1 | 2 | 3;

const TIER_2: readonly Provider[] = ['dependencies', 'callGraph', 'vulnSymbols'];
const TIER_1: readonly Provider[] = [...TIER_2, 'semantics', 'frameworks', 'taint'];

/**
 * The tier the declared providers allow. A tier is only granted once the adapter also passes the
 * conformance kit for it (ARCHITECTURE §7.4).
 */
export function claimedTier(coverage: CoverageDeclaration): CoverageTier {
  const has = (provider: Provider): boolean => coverage.providers.includes(provider);
  if (TIER_1.every(has)) {
    return 1;
  }
  return TIER_2.every(has) ? 2 : 3;
}

const VERSION_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/** Whether two protocol versions can talk: both well-formed with the same MAJOR. */
export function isProtocolCompatible(a: string, b: string): boolean {
  const left = VERSION_PATTERN.exec(a);
  const right = VERSION_PATTERN.exec(b);
  return left !== null && right !== null && left[1] === right[1];
}
