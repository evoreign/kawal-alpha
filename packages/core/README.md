# @kawal/core

Shared foundations: errors, results, clock, ordering, canonical JSON, hashing, logger interface, the
schemas' generated types and validators, config, fingerprints, scoring, and the gate.

|           |                                                                                  |
| --------- | -------------------------------------------------------------------------------- |
| Location  | `packages/core`                                                                  |
| Kind      | package                                                                          |
| Status    | In progress (M0): foundations, schemas, config, fingerprints, scoring, gate done |
| Milestone | M0                                                                               |

## Requirements covered

| ID         | Status  | Tests                                                                        |
| ---------- | ------- | ---------------------------------------------------------------------------- |
| NFR-01     | Partial | `src/canonical-json.test.ts`, `src/compare.test.ts`, `src/errors.test.ts`    |
| FR-CFG-01  | Partial | `src/schema-validation.test.ts`, `src/config.test.ts`, `src/glob.test.ts`    |
| FR-COST-03 | Partial | `src/fingerprint.test.ts` (formulas; js-ts normalizer in adapters/js-ts)     |
| FR-DEC-10  | Done    | `src/schema-validation.test.ts`                                              |
| FR-PRIO-02 | Partial | `src/gate.test.ts` (policy expressions, kind scoping, broken expressions)    |
| FR-LANG-02 | Partial | `src/schema-validation.test.ts`, `src/paths.test.ts` (adapter output checks) |
| SEC-04     | Partial | `src/hidden-text.test.ts` (hidden characters stripped and counted)           |
| NFR-08     | Partial | `src/errors.test.ts` (results for expected failures)                         |

## Public API

- `cvss31BaseScore(vector)`: the CVSS v3.1 (and 3.0) base score per the FIRST specification.
- `scoreRisk(inputs)`, `RiskInputs`: the deterministic risk score (ARCHITECTURE §6) with each term recorded, and the default gate tier (`block` ≥ 80, `warn` ≥ 50, else `info`). `exploitPoints` carries exploit points already worked out (KEV, EPSS) when a finding is re-scored, so reachability keeps them. `cweDefaultBase` holds the default severities of the CWEs Kawal's code rules report. A `bug` finding (advisory correctness bug) is scored low and lands in tier `info`.
- `applyGate(findings, config)`, `parseGateExpression(source)`, `gateIssues(config)`, `GateExpression`: the gate policy in `.kawal.yml` (FR-PRIO-02). A finding's tier is its risk-based tier, raised to `block` or `warn` when an expression in `gate.block` or `gate.warn` holds; rules never lower a tier. Expressions are parsed by Kawal's own parser, never `eval` (at most 500 characters, nesting 32): `! && || == != < <= > >=`, parentheses, numbers, quoted strings, `true`, `false`, `null`, and names. Every finding has `risk`, `kind`, `exposure`, `reachability`, `status`, `new`, `coverage_tier`; one kind's fields are written `<kind>.<field>` and make the expression apply only to that kind: `sca` (`reachable`, `kev`, `epss`), `secret`, `taint` (`verdict`), `iac`, `chain` (`starts_unauthenticated`), each with the common fields too (`secret.new`). Unknown names are config errors (`validateConfig` reports them at `/gate/<tier>/<n>`), so a typo can't silently turn a rule off.
- `hygieneReason(file)`, `isHygienePath(file)`, `shippedCallers(functions, calls)`: whether a path is not shipped code (a test, mock, fixture, generated or minified file, by path alone: no language is named), and who calls each function counting only callers in shipped code. The risk score, the facts diff and the repo map all use them, so a test never makes production code look busier or riskier (FR-RISK-01, FR-DIFF-03, FR-MAP-01).
- `KawalError`, `isKawalError`: typed errors with a stable `code`.
- `Result`, `Ok`, `Err`, `ok`, `err`: expected failures as values.
- `Clock`, `fixedClock`: injected time source.
- `compareStrings`, `compareNumbers`, `byStringKey`: locale-independent comparators.
- `toCanonicalJson`, `JsonValue`: canonical JSON (sorted keys, no whitespace).
- `sha256Hex`, `hashCanonical`: SHA-256 of text or of a value's canonical JSON.
- `Logger`, `LogFields`, `silentLogger`: structured logging interface.
- `computeFingerprint`, `FingerprintInput`, `FINGERPRINT_VERSION`: fingerprint formulas per finding kind (ARCHITECTURE §4.4).
- `CodeNormalizer`, `SliceInput`, `LineRange`, `whitespaceNormalizer`, `normalizeLineEndings`, `sliceLines`: the normalizer contract adapters implement, and the parser-free fallback.
- `parseConfig(text)`, `DEFAULT_CONFIG`, `hashConfig(config)`: loads `.kawal.yml` safely (core YAML schema, no aliases, merge keys, custom tags, or duplicate keys; any YAML warning fails) and validates it.
- `matchesGlob(path, glob)`, `filterPaths(files, include, exclude)`: `paths.include` / `paths.exclude` globs (`**`, `*`, `?`; a trailing `/` means everything below).
- `validateScanResult`: checks a `ScanResult` (`schemas/scan-result.schema.json`), including its `facts` (routes, call graph, dependencies, repo map, risk, and the structural diff).
- `validateConfig`, `validateFinding`, `SchemaIssue`: schema validation with sorted, path-qualified issues.
- `validateAdvisorySnapshotManifest`, `validateAdvisorySnapshotLine`, `validateExploitLine`: an advisory snapshot's manifest, data lines, and exploit (KEV and EPSS) lines (`schemas/advisory-snapshot.schema.json`), read from disk.
- `validateGitleaksReport`, `validateOpengrepReport`, `validateFixtureExpectations`: third-party tool reports read in the analyze stage, and a fixture's `expected.json` answer key.
- `stripHiddenChars(text)`, `HiddenText`, `HiddenKind`: removes bidirectional controls, zero-width characters, Unicode tag characters, and other control characters (SEC-04), and returns the clean text with a count per kind removed, so the attempt can be flagged. Ordinary non-English text and emoji are kept.
- `validateAdapterMessage`, `validateAdapterResult`, `AdapterMethod`, `AdapterMethodResults`: adapter-protocol messages, and a result checked against the method that was called.
- `isRepoPath`: whether a path is repository-relative POSIX with exactly one spelling (same rule as the schemas' `RepoPath`).
- Generated types (`KawalConfig`, `Finding`, `FindingKind`, `Tier`, `Reachability`, `AdapterMessage`, `Detection`, `CoverageDeclaration`, `ScanResult`, `ScanFacts`, `DependencyFacts`, `RepoMap`, `RiskFacts`, `FactsDiff`, …) from `schemas/`. `FindingKind` includes `prompt_injection`, which fingerprints like `iac`, `ci_workflow`, and `bug` (rule, file, resource).

## Error codes

| Code                        | Meaning                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `FINGERPRINT_INPUT_INVALID` | A fingerprint input has a Windows/absolute path, a raw secret instead of its hash, or a non-hash chain member |
| `CANONICAL_JSON_INVALID`    | The value has no exact JSON form (non-finite number, -0, Date, Map, …)                                        |

## Dependencies

- `ajv`: JSON Schema validation (MIT; no install scripts).
- `yaml`: `.kawal.yml` parsing (ISC; no dependencies, no install scripts; one maintainer, eemeli, widely used).
- Node.js built-ins (`node:crypto` for SHA-256).
