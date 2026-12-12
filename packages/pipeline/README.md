# @kawal/pipeline

The staged scan job (fetch, resolve, analyze) shared by the CLI and the runner.

|           |                                                                                 |
| --------- | ------------------------------------------------------------------------------- |
| Location  | `packages/pipeline`                                                             |
| Kind      | package                                                                         |
| Status    | In progress (M1): analyze stage with dependencies, analyzers, and scan facts    |
| Milestone | M0 (skeleton); analyzers join from M1; fetch and resolve with `fetch`/`sandbox` |

## Requirements covered

| ID               | Status  | Tests                                                                                                                                                                                            |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FR-UX-03         | Partial | `src/scan.test.ts` (`notAnalyzed`: the changed files the code checks did not read)                                                                                                               |
| FR-SEC-01        | Partial | `src/scan.test.ts` (analyzers that read every file get minified files, nobody gets vendored ones)                                                                                                |
| FR-LANG-03       | Partial | `src/scan.test.ts` (every applicable adapter runs)                                                                                                                                               |
| FR-LANG-04       | Partial | `src/scan.test.ts` (claimed tier recorded per adapter)                                                                                                                                           |
| NFR-01           | Partial | `src/scan.test.ts` (identical bytes regardless of file order)                                                                                                                                    |
| NFR-08           | Partial | `src/scan.test.ts` (a failing analyzer is recorded, scan goes on)                                                                                                                                |
| FR-SCA-02        | Partial | `src/scan.test.ts` (the scan reports vulnerable dependencies)                                                                                                                                    |
| FR-AUTH-04       | Partial | `src/scan.test.ts` (the route check for a missing guard)                                                                                                                                         |
| FR-REACH-01      | Partial | `src/scan.test.ts` (reachable findings re-scored; call graph kept)                                                                                                                               |
| FR-DIFF-01       | Partial | `apps/cli/test/delta.test.ts` (the facts diff of a change scan)                                                                                                                                  |
| ADR-019 (J1, J2) | Partial | `src/structure.test.ts` (`buildStructure`: parsed vs cached files), `src/scan-repository.test.ts` (`ScanInput.repository`: reachability, siblings, baseline vs new, findings stay on the change) |

## Public API

- `runScan(input)`, `ScanInput`: applies `paths.include` / `paths.exclude`, selects the adapters
  that own files, resolves each adapter's dependencies (an adapter may read only files it owns,
  through `readText`; dependencies pointing elsewhere are dropped), matches them with `@kawal/sca`
  when an advisory snapshot is given, and returns a `ScanResult` validated against
  `schemas/scan-result.schema.json`. `advisorySnapshotId` records the snapshot used, or null when
  dependency matching was skipped (no snapshot, or no way to read manifests). A dependency must
  point at a whole line range of a file its adapter owns. It does no I/O itself: the caller lists the
  files, loads the config and the snapshot, and creates the adapters.
- `ScanAnalyzer`, `AnalyzerOutput`, `AnalyzerContext`, `FileOwner`: a language-neutral analyzer
  (ARCHITECTURE §8), such as secrets or taint, that the caller builds because it does its own
  I/O. `runScan` runs it with a context: the files in scope; `normalize(file, lines)`, the code
  of those lines normalized by the adapter that owns the file (core's whitespace normalizer when
  none does), for fingerprints, reading each file once; and `ownerOf(file)`, that adapter and its
  claimed tier. Only its findings in the files in scope are kept. With `everyFile: true` (the
  secrets analyzer) the files are the files in scope plus the minified bundles
  (`GENERATED_FILES`) the code checks leave out; its findings there are kept. Adapters, routes,
  the call graph and every other analyzer never see them. `ScanInput.vendoredFiles` (changed
  files in a folder of installed dependencies, as the caller found them) is for the record only:
  no analyzer reads them, and a finding reported there is dropped. `paths` applies to all of
  them. The result lists both in `notAnalyzed` (`counts` per reason, `generated`, `vendored` or `too-large`, and up to 100 `files`: `too-large` ones first, then the others, each group sorted by path); the property is absent when there are none. An analyzer that can't run here
  (`unavailable`) is recorded as `skipped` with the reason; `AnalyzerOutput.unread` (files the analyzer was given and did not read for their size) are listed as `too-large`; the analyzer stays `ok`, so a base-side `unread` never marks head findings `baseline`. One that throws, or reports an empty
  version or a rule-set version that isn't a SHA-256, is recorded as `failed` with the reason and
  none of its findings, and the scan goes on (NFR-08).
- `ScanInput.delta` (`{ mergeBase, baseline, baseRoutes?, baseFacts?, changedLines? }`): set when `files` are only a change's files. Each
  finding is `baseline` if its fingerprint is in `baseline` (found in the same files at the merge
  base), else `new`, before the gate runs; the result records `delta.mergeBase`; and when no
  dependency was resolved from the changed files, `dependencies` is `skipped` ("no manifest or
  lockfile changed", FR-SCA-04).
- `ScanInput.dependencyContext`: unchanged files of the snapshot that dependency providers may
  also read in a delta scan. Each provider gets those its `companions` names for its changed files
  (the manifest beside a changed lockfile, say), and findings may point at them; no other analyzer
  sees them (FR-SCA-04).
- `ScanInput.ignored`: fingerprints marked as false positives (FR-PR-10). Their findings stay in
  the result as `ignored` with tier `info`, set after the gate, so they never block.
- Routes (FR-AUTH-04): an adapter with a `frameworks` provider extracts the routes of the files it owns, and `@kawal/authz` flags a route missing the guard its siblings share (`kind: authz`). Recorded as the `authz` analyzer, present only when some adapter extracts routes; a provider that throws makes it `failed` and the scan goes on.
- `ScanInput.delta.baseRoutes`: the routes of the changed files at the merge base, which the CLI takes from the base scan's `facts`. With them the route check also reports a route that lost a guard in the change (FR-AUTH-05), and the result gets a facts diff (below).
- `ScanInput.delta.baseFacts` (`{ callGraph?, dependencies? }`): the rest of what the base scan of those files found, for the facts diff. A part that is missing is not compared.
- `ScanInput.delta.changedLines` (FR-RISK-03): the line ranges of each file the change touched, for the risk ranking. A file that is not listed counts as changed throughout; without it every function in the files counts as changed.
- Reachability (FR-REACH-01): an adapter with a `callGraph` provider builds the graph of the files it owns (in a change, only the changed files, so a route in an unchanged file is not seen), and `@kawal/reachability` re-scores code findings that route handlers can reach. Recorded as the `reachability` analyzer, present only when some adapter builds a graph; a provider that throws makes it `failed` and the findings stay as they were.
- `ScanInput.vulnSymbols` (FR-REACH-02): which functions of which packages advisories are about; with them a dependency finding whose vulnerable function the application calls is scored for whether a route handler reaches it. The CLI loads them from the rules folder of the image.
- A result holds `facts.callGraph` (the functions, the calls between them, and the route handlers; at most 5000 functions and 20000 calls, functions reachable from a route kept first, `truncated` says if it was cut), so a reader of the result, such as an AI review, can navigate the code without re-deriving it.
- `AnalyzerContext.callGraph()`: the call graph of the files in scope, for analyzers that follow values across functions (taint). It is built lazily, once, shared with the reachability step, and is undefined when no adapter builds one or building failed. `AnalyzerCallGraph` is the part analyzers see (functions and calls).
- A result holds `facts.routes` (the routes found, with their guards) when an adapter reported some: structure, not findings, for later checks and for anyone reading the result.
- A result holds `facts.dependencies` (the resolved packages with ecosystem, name, version, `direct`, and `scope`; at most 10,000, `truncated` says if it was cut) when dependencies were resolved.
- A result holds `facts.repoMap` (`@kawal/repo-map`: modules, hub functions, sinks, main dependencies) when it has any module.
- A change scan (`delta` set) with a call graph holds `facts.risk` (`@kawal/risk`): the changed functions and areas ranked by where attention should go first.
- A change scan with `delta.baseRoutes` holds `facts.diff` (`@kawal/facts-diff`): what changed in the structure between the merge base and the new version.
- Every result lists what was checked in `analyzers`, sorted by id: `dependencies` (OSV; `skipped`
  without a snapshot) and each caller analyzer, with its tool, version, rule-set version
  (`ruleset`, FR-UX-11), status, and reason.

Why a package and not part of `core` or the CLI: `core` sits below `adapter-host`, so it can't
select adapters, and the runner (M6a) must run exactly the same job as the CLI (ARCHITECTURE §2).

## Error codes

| Code                           | Meaning                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `SCAN_RESULT_INVALID`          | The scan produced a result that breaks its schema (a bug)                                                    |
| `SCAN_INPUT_INVALID`           | Two analyzers share an id, or an analyzer needs normalized code but files can't be read (bugs in the caller) |
| `SCAN_FILE_DENIED`             | An adapter read a file it doesn't own, or an analyzer asked to normalize a file outside the scope            |
| `SCAN_ANALYZER_OUTPUT_INVALID` | An analyzer reported versions that don't fit the scan result; recorded as that analyzer `failed`             |

Adapter errors (`ADAPTER_*`) from `@kawal/adapter-host` pass through unchanged.

## Dependencies

- `@kawal/adapter-host`: adapter selection and detection checks.
- `@kawal/adapter-sdk`: the `LanguageAdapter` interface and `claimedTier`.
- `@kawal/core`: config hashing, path filtering, schema validation, types.
- `@kawal/advisories`: the `AdvisoryIndex` type.
- `@kawal/sca`: dependency vulnerability matching.
- `@kawal/authz`: missing-guard and removed-guard findings.
- `@kawal/reachability`: re-scoring findings that route handlers can reach.
- `@kawal/facts-diff`: the `facts.diff` entries of a change scan.
- `@kawal/risk`: the `facts.risk` ranking of a change scan.
- `@kawal/repo-map`: the `facts.repoMap` map of the scanned code.
