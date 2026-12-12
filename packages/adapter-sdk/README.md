# @kawal/adapter-sdk

LanguageAdapter interface, canonical symbol IDs, and the adapter conformance kit.

|           |                                                                               |
| --------- | ----------------------------------------------------------------------------- |
| Location  | `packages/adapter-sdk`                                                        |
| Kind      | package                                                                       |
| Status    | In progress (M0): interface, symbol IDs, conformance kit skeleton done        |
| Milestone | M0 (skeleton), then each milestone adds its providers and per-tier kit checks |

## Requirements covered

| ID         | Status  | Tests                                                               |
| ---------- | ------- | ------------------------------------------------------------------- |
| FR-LANG-01 | Partial | `LanguageAdapter` is the only way language specifics reach the core |
| FR-LANG-02 | Partial | `src/symbol-id.test.ts` (canonical symbol IDs)                      |
| FR-LANG-04 | Partial | `src/adapter.test.ts` (claimed tier from providers)                 |
| FR-LANG-06 | Partial | `src/adapter.test.ts` (protocol version compatibility)              |
| FR-LANG-07 | Partial | `src/conformance.test.ts` (each check fires on a broken adapter)    |
| FR-SCA-01  | Partial | `src/dependency-paths.test.ts` (why a dependency is installed)      |

## Public API

- `DependencyProvider`, `RepoReader`, `ResolvedDependency`, `VersionOrder`: the optional
  `dependencies` provider (FR-SCA-01): resolves exact installed versions with the line that declares
  each, and may supply its ecosystem's version order and name rule. A dependency may carry `scope`
  (`dev` when only development dependencies lead to it, `prod` otherwise) and `via` (the names from
  the declared dependency to it). In-process only for now.
- `traceDependencies(input)`, `DependencyEdges`, `DependencyTrace`: for each package reachable from
  the project's roots, whether production code depends on it and the shortest chain that pulls it
  in (`scope` and `via`), so an adapter can fill those fields from a lockfile's edges. Production
  roots are walked first, then development roots; the same lockfile always gives the same paths.
- `FrameworkProvider`, `Route` (the optional `frameworks` provider, FR-AUTH-01): the web routes of
  the files an adapter owns, each with its method, path, router or controller (`group`), the
  guards on it, whether it is `public`, and, where the route names one, its `handler` as written
  (for languages where the handler is not the code under the registration). In-process only for now.
- `CallGraphProvider`, `CallGraph`, `FunctionFact`, `EntryPoint`, `ExternalCall` (the optional
  `callGraph` provider, FR-REACH-01): the functions (each with its parameter names, `params`), the calls between them that can be resolved
  without type information, the route handlers, and the calls into packages. An edge is a call that
  does happen; a missing edge means unknown, never "no call".
- `LanguageAdapter`, `RepoView`: the adapter interface (ARCHITECTURE §7.1). Methods are async, so an
  out-of-process adapter wrapped by the adapter host has the same shape as an in-process one.
- `PROTOCOL_VERSION`, `isProtocolCompatible(a, b)`: the adapter protocol version (MAJOR.MINOR);
  compatible when MAJOR matches.
- `claimedTier(coverage)`, `CoverageTier`: the tier the declared providers allow (ARCHITECTURE §7.2).
  It is granted only after the adapter passes the kit for that tier.
- `formatSymbolId(parts)`, `parseSymbolId(id)`, `SymbolIdParts`: canonical symbol IDs
  (ARCHITECTURE §4.1). `parseSymbolId` accepts exactly what `formatSymbolId` produces.
- `encodeMessage`, `MessageDecoder`, `MAX_MESSAGE_BYTES`: LSP-style `Content-Length` framing. The
  decoder treats its input as untrusted: oversized or malformed frames throw
  `ADAPTER_PROTOCOL_ERROR`.
- `serveAdapter(adapter, io)`, `MessageIo`, `RPC_ERROR`: serves a TypeScript adapter over the
  protocol, so it can also run out of process. `initialize` must come first; an incompatible
  protocol version is refused.
- `checkConformance(adapter, fixture)`, `ConformanceFixture`, `ConformanceSample`,
  `ConformanceIssue`: the conformance kit. Returns the failed checks; an empty list passes. It
  doesn't depend on a test framework: adapters call it from their own tests.

## Conformance checks (M0)

| Check                      | Fails when                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `identity.schema`          | ID, version, or coverage don't match `InitializeResult`                                                                       |
| `identity.protocol`        | The protocol MAJOR differs from `PROTOCOL_VERSION`                                                                            |
| `detect.schema`            | The detection doesn't match the schema (e.g. a `../` path)                                                                    |
| `detect.subset`            | It owns a file that isn't in the snapshot                                                                                     |
| `detect.sorted`            | `files` or `ecosystems` is unsorted or has duplicates                                                                         |
| `detect.deterministic`     | Two runs differ                                                                                                               |
| `detect.order-independent` | The order of the file listing changes the result                                                                              |
| `detect.expected`          | The owned files differ from the fixture's `expectedFiles`                                                                     |
| `normalize[i].*`           | `deterministic`, `line-shift`, `crlf`, `sensitive` (a code change must show), `range` (a range past the end must be rejected) |
| `fixture`                  | The fixture has no samples                                                                                                    |

A check that throws is reported under its group (`detect`, `normalize[i]`) instead of crashing the
kit.

## Error codes

| Code                     | Meaning                                                         |
| ------------------------ | --------------------------------------------------------------- |
| `ADAPTER_PROTOCOL_ERROR` | `MessageDecoder` got an oversized or malformed frame            |
| `SYMBOL_ID_INVALID`      | `formatSymbolId` got a part that can't be written unambiguously |

## Dependencies

- `@kawal/core`: generated protocol types, schema validation, repo-path rule, comparators.
