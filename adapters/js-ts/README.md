# @kawal/adapter-js-ts

JavaScript/TypeScript language adapter: detection, the tree-sitter code normalizer for fingerprints,
npm dependencies, routes with their guards, and the call graph.

|           |                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------- |
| Location  | `adapters/js-ts`                                                                                              |
| Kind      | adapter                                                                                                       |
| Status    | In progress: detection, normalizer, npm dependencies, routes, and call graph done; passes the conformance kit |
| Milestone | M0 (normalizer), M2 (dependencies, call graph), M3 (taint, frameworks)                                        |

## Requirements covered

| ID          | Status  | Tests                                                                                                                                                        |
| ----------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FR-COST-03  | Partial | `src/normalizer.test.ts` (normalized slices for fingerprints)                                                                                                |
| NFR-01      | Partial | `src/normalizer.test.ts`                                                                                                                                     |
| FR-LANG-03  | Partial | `test/conformance.test.ts` (files and npm ecosystem detection)                                                                                               |
| FR-LANG-07  | Partial | `test/conformance.test.ts` (passes the M0 conformance kit)                                                                                                   |
| FR-AUTH-01  | Partial | `src/routes.test.ts` (Express, Fastify and NestJS routes with guards)                                                                                        |
| FR-REACH-01 | Partial | `src/call-graph.test.ts` (call graph, entry points, parameter names, barrels, workspace packages, declared types), `src/tsconfig.test.ts` (tsconfig aliases) |

## Public API

- `createJsTsAdapter(): Promise<LanguageAdapter>`: the adapter. Coverage: `normalizer`, `dependencies`,
  `frameworks`, `callGraph` (tier 3 claimed). Dependencies (`src/dependencies.ts`): for each `package.json` outside
  `node_modules/`, the versions installed per the lockfile beside it (`npm-shrinkwrap.json`,
  `package-lock.json` v1/v2/v3, `yarn.lock` classic or Berry, or `pnpm-lock.yaml` v6/v9; a workspace
  member without a lockfile of its own uses the one at its workspace root), or exact pins when there
  is no lockfile;
  ranges are never guessed at. A direct dependency points at its `package.json` line, a transitive
  one at its lockfile entry. In a pnpm lockfile holding several versions of one package, only the
  version the root importer resolved is direct. A project whose manifest or lockfile can't be read
  (too large, unreadable) contributes nothing rather than guessed versions. Git, file, link and workspace
  sources are skipped (not registry releases); a Berry npm alias is named by the package really
  installed. The yarn parsers were checked against the full lockfiles of large public projects (2284
  of 2284 classic entries, 2050 of 2050 Berry entries). `detect` owns the supported source files plus npm manifests and lockfiles
  (`package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`), never
  anything under `node_modules/`, and reports the `npm` ecosystem when a manifest or lockfile is present.
- `createJsTsNormalizer(): Promise<CodeNormalizer>`: parses `.js .mjs .cjs .jsx .ts .mts .cts .tsx`
  with tree-sitter and returns the code tokens on the requested lines, joined by single spaces.
  Comments (including `<!--` / `-->`), whitespace, line breaks, and CRLF don't change the result;
  code changes do. Every statement end is emitted as `;`, whether written or inserted by automatic
  semicolon insertion, so `return⏎x` differs from `return x`. String and template-literal text is kept verbatim; `${...}` is normalized like
  other code. A token spanning several lines contributes only its lines inside the range. A range
  that starts past the end of the file throws `RangeError`.
- `frameworks.routes(repo)` (`src/routes.ts`, FR-AUTH-01): the routes of the files it owns, with the guards on each. Express and Fastify: `<name>.<verb>('/path', ...middleware, handler)` where `<name>` is bound to `express()`/`Router()`/`fastify()` (or is a parameter called `app`, `router`, `server`, `api`, `fastify`); middleware whose name looks like an access check (`auth`, `guard`, `role`, `jwt`, `permission`, ...) is a guard, and `<name>.use(guard)` (Fastify: `addHook('onRequest', guard)` and the other hooks that run before the handler, or such a guard in the route's own options) covers the routes registered after it (under its path prefix, if it has one). NestJS: methods of a `@Controller` class, with `@UseGuards(...)` and `@Roles`-style decorators on the class or the method; `@Public()` marks a route open. Not covered yet: `router.route(path)` chains, routers defined in another file, global guards (`APP_GUARD`), guards applied where a router is mounted, Next.js, tRPC.
- `callGraph.build(repo, routes)` (`src/call-graph.ts`, FR-REACH-01): the functions of the files it owns, the calls between them, and the route handlers (entry points). Resolved without types: a call to a function of the same file or imported from another file of the repository (ES imports and `require` of relative paths, named, default, aliased, namespace), `this.method()`, and `this.property.method()` where the property's type is declared on the class (a constructor parameter property, as in NestJS) and names a class of the repository; a function also gets an edge to the callbacks and inner functions defined in it. CommonJS (`module.exports`, `exports.f`), `const x = new C()` followed by `x.method()`, and constructor functions with `C.prototype.m = ...` resolve too. Every function records `params`, its parameter names in order (`''` for a destructuring pattern or a rest), which the facts diff uses to see a changed signature (FR-DIFF-04). Three more shapes resolve, each only through declared code and never by method name (2026-11-14): (1) **barrels**: `export * from './x'`, `export { f } from`, `export { f as g } from`, `export { default as f } from` and `import { f }; export { f }`, followed at most 8 files deep; a cycle, two sources for one name, or the depth limit gives no edge; (2) **workspace packages** (`src/workspace.ts`): a bare import of a package whose `package.json` `name` is in the repository (`@scope/pkg`, `@scope/pkg/sub`), through `exports['.']` (only the `node`, `import`, `require` and `types` conditions, then `default`; never `browser`, `development` and the like), `module`, `main` or `types` when that file exists, with `exports` subpaths matched like Node (an exact key first, then the pattern with the longest prefix before the `*`), else its source counterpart (`dist|lib|build|out` to `src`, `.js` or `.d.ts` to `.ts`), else `src/index.*`, `index.*`; **a folder is a package only if a workspace declaration lists it**: the `workspaces` of a package.json (array, or `{ packages }`) or `packages:` in `pnpm-workspace.yaml` (plain block list; any other form registers nothing), with `*` (one segment), `**` and `!` globs, and with no declaration nothing resolves; a package.json under `node_modules` never counts; a name two package.json files claim resolves nothing, and the importing file must lie in the package or under a package.json that lists it as a dependency; (3) **declared types**: `x.m()`, `x.p.q.m()` and `this.p.q.m()` where `x` is a parameter (plain or destructured, `({ core }: AppContext)`) or a local with a type annotation, each property is a declared type of an interface, a type literal, a class field or constructor property, or `ReturnType<typeof f>` of a function whose only `return` is an object literal (`new C()`, a local `const x = new C()`, a function), and `m` is a method of a class or a function in that literal; at most 8 type hops. Only classes declared at the top level of a file count (not in a function or namespace), a name declared twice is unknown, `static` methods, getters and setters are not instance methods, a method that a class extending the declared class overrides gives no edge on the declared type, a type declared inside a function hides an imported one, and `ReturnType<typeof f>` needs a `const` or a function declaration. A parameter or local that has the name of an import or a top-level function hides it in plain calls (`run()`). Generics, unions, arrays, `any`, `unknown`, interface methods, a merged or repeated declaration, a spread in the returned literal, a shadowed name and anything else uncertain give no edge. Per-file parts (re-exports, type declarations, returned objects, parameter bindings, bare imports, each package.json) are cached with the file; everything that needs another file (which file a bare specifier names, what a re-export leads to, what a type is) is resolved when the graph is linked. Not done: tsconfig `references`, `rootDirs` and an `extends` into a package (`paths` and `baseUrl` are followed, see the next item), `require` of a workspace package, class inheritance, aliases of a typed value (`const o = core.orders`), the value a function call returns. Everything else (calls through variables, callbacks passed in, dynamic names, external packages) is left out: a missing edge means unknown. Calls into packages are listed apart as `externals` (`_.template(...)`, `import { merge } from 'lodash'`, `require('js-yaml').load`): package and function used, once per calling function.
- `tsconfig.json` aliases (`src/tsconfig.ts`, FR-REACH-01, adapter 0.4.0): `compilerOptions.paths` and `baseUrl` turn a bare import such as `@/lib/db` or `@libs/core/x` into a repository file. The adapter owns `tsconfig.json`, `tsconfig.*.json` and `jsconfig.json` and reads them as plain data with its own small JSONC reader (comments and trailing commas); nothing in them is given to a tool (AGENTS.md, SECURITY SEC-01). An `extends` is followed only to a relative path inside the repository (5 hops at most, cycle-safe, memoized): the file itself, with `.json`, or a folder's `tsconfig.json`; the adapter reads those files whatever their name (`./config/base.json`). `paths` and `baseUrl` of the nearest file in the chain win; `paths` are relative to `baseUrl`, else to the file that defines them. A tsconfig applies to files under its folder. As for TypeScript, `tsconfig.json` governs a folder, else `jsconfig.json`; `tsconfig.*.json` files count only as `extends` targets. The nearest folder with a governing config decides, even if it has no aliases. Absolute targets, `baseUrl` and `extends` (`/x`, `C:...`) are skipped, and backslashes are read as `/`. Matching follows TypeScript: an exact key, else the pattern with the longest prefix before `*`, then each target in order, mapped to a file like a relative import (extensions, `index`, `.js` to `.ts`) but without the `dist|lib|build|out` to `src` remap that package entries get, so `lib/*` never reaches `src/*`; `baseUrl` last. No file, no edge, and workspace packages still apply. The per-file part is cached by content (`structure` facet `tsconfig`); `extends` and matching happen at link time, so editing only a tsconfig changes the graph on a warm cache. Bounds: 256 KB per file, 200 patterns, 8 targets each, patterns of 256 and targets of 512 characters, one `*` each, 4 bases per `extends`, 500 tsconfig files (over that, no alias resolves in the repository: fail closed), specifiers of 1,024 characters. Not followed: `extends` into a package (`@tsconfig/node20`), `references`, `include`/`exclude`, `rootDirs`, `moduleSuffixes`, a tsconfig given by the repository to any tool.
- `SUPPORTED_EXTENSIONS`: the file extensions above.

## Error codes

| Code                          | Meaning                                   |
| ----------------------------- | ----------------------------------------- |
| `NORMALIZER_UNSUPPORTED_FILE` | The file extension has no JS/TS grammar   |
| `NORMALIZER_PARSE_FAILED`     | tree-sitter returned no tree for the file |

## Dependencies

- `@kawal/adapter-sdk`: the `LanguageAdapter` interface, protocol version, and conformance kit.
- `@kawal/core`: the `CodeNormalizer` contract, line handling, and comparators.
- `@vscode/tree-sitter-wasm` (MIT, maintained by Microsoft for VS Code): the tree-sitter runtime
  plus JavaScript, TypeScript, and TSX grammars as WebAssembly, built together, with no install
  scripts or native code. Its runtime is CommonJS, so it is imported as a default import.
