# @kawal/repo-map

A bounded, deterministic map of the scanned code (what CodeRabbit and Greptile call whole-repo understanding, here from facts only): modules, the functions many others call, code findings with a source-to-sink path, and the main dependencies.

|           |                                                            |
| --------- | ---------------------------------------------------------- |
| Location  | `packages/repo-map`                                        |
| Kind      | package                                                    |
| Status    | In progress                                                |
| Milestone | AI-lane groundwork (Phase 1c); no roadmap milestone number |

## Requirements covered

| ID        | Status | Tests                                                   |
| --------- | ------ | ------------------------------------------------------- |
| FR-MAP-01 | Done   | `src/map.test.ts`, `packages/pipeline/src/scan.test.ts` |

## Public API

- `buildRepoMap(input)`, `RepoMapInput`: returns the map (`scope`, `modules`, `hubs`, `sinks`, `dependencies`).
- Hubs are the functions shipped code leans on: callers in test, mock or fixture files do not count, and a helper that lives in such a file is not listed (`shippedCallers`, `isHygienePath` in `@kawal/core`).
- `MAX_MODULES` (30), `MAX_HUBS` (10), `MAX_SINKS` (20), `MAX_DEPENDENCIES` (30).

## Notes

- Modules are directories two levels deep. Clustering the call graph (with a fixed seed) can replace this later without changing the shape.
- Routes are not repeated here: `facts.routes` has them all with guards and the public flag; the map gives per-module counts, including routes that have no guard and are not public.
- In a change scan the map covers the changed files (`scope: changed_files`); callers are counted inside the scanned files only.

## Dependencies

- `@kawal/adapter-sdk`: the route type.
- `@kawal/core`: `compareStrings` and the generated types.
