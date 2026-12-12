# @kawal/facts-diff

The structural difference between a change's base and head: routes, guards, reachability, taint paths, callers, signatures, dependencies. Pure code, no model: the developer's own AI (and the reports built on this) get "what changed in the structure", not only the text diff.

|           |                                                            |
| --------- | ---------------------------------------------------------- |
| Location  | `packages/facts-diff`                                      |
| Kind      | package                                                    |
| Status    | In progress                                                |
| Milestone | AI-lane groundwork (Phase 1a); no roadmap milestone number |

## Requirements covered

| ID         | Status | Tests                                                                         |
| ---------- | ------ | ----------------------------------------------------------------------------- |
| FR-DIFF-01 | Done   | `src/diff.test.ts`, `apps/cli/test/delta.test.ts`, `apps/cli/src/job.test.ts` |
| FR-DIFF-02 | Done   | `src/diff.test.ts`, `apps/cli/test/delta.test.ts`                             |
| FR-DIFF-03 | Done   | `src/diff.test.ts`                                                            |
| FR-DIFF-04 | Done   | `src/diff.test.ts` (js-ts, Python and Go record parameters)                   |
| FR-DIFF-05 | Done   | `src/diff.test.ts`, `apps/cli/test/delta.test.ts`                             |

## Public API

- `diffFacts(input)`: compares a base side and a head side (routes, call graph, packages) with the head's findings, and returns sorted entries (`FactsDiff`).
- `MAX_ENTRIES`: entries beyond this are cut and `truncated` is true.
- `reachedFrom(graph)`: for every function a route reaches, the first route (in entry order) that does.
- Types `DiffInput`, `DiffSide`, `FactsDiff`, `FactsDiffKind`.

`callers_changed` counts callers in shipped code only, and a function that lives in a test, mock or fixture file gets no entry: a new test is not a change in what the application depends on.

Entry kinds: `route_added`, `route_removed`, `guard_added`, `guard_removed`, `route_made_public`, `newly_reachable`, `taint_path_added`, `callers_changed`, `signature_changed`, `dependency_added`, `dependency_removed`, `dependency_version_changed`.

## How things are matched across the change

Both sides hold only the files the change touched, so nothing is ever reported about a file the change did not touch. A route that moved to a file that was not scanned looks removed; the entry says so.

- Routes: the same by framework, method and path (added, removed). For guards the same by router, method and path, the comparison behind the lost-guard finding (FR-AUTH-05), which this package reuses; a diff entry names that finding's fingerprint instead of making a second finding.
- Functions: the same by file and name. A name that appears twice in a file on either side is skipped, never guessed. A renamed function looks like one removed and one added; no rename guessing yet.
- `newly_reachable` is about functions that exist on both sides. The wording is "not proven reachable before" (ADR-014: a missing call means unknown), never "was unreachable". A function new in this change is not listed (its route or file is).
- `callers_changed` counts callers in the touched files and is skipped when either graph was cut.
- Functions: a changed parameter list is `signature_changed`, only when both sides record `params`.
- Packages: by ecosystem and name; versions are compared as sets, so a package with two installed versions is handled. Each entry notes direct or indirect and production or development only. Packages that the scan did not resolve (no advisory snapshot) are not compared.
- Order: kind, subject, detail with plain code-unit comparison; IDs are `FD-` plus a hash of kind, subject and a seed. No clock, no randomness.

## Dependencies

- `@kawal/adapter-sdk`: the route, function and entry types.
- `@kawal/authz`: `findRemovedGuards` and `sameRoute`, so the diff and the finding never disagree.
- `@kawal/core`: `compareStrings`, `sha256Hex`, and the generated entry types.
