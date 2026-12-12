# @kawal/risk

Ranks where a reviewer's attention should go first: the changed functions by a score that is exactly the sum of listed signals, and the files by the sum of their functions' scores. Computed from the scan's facts only; no model, and a function's name is never a signal.

|           |                                                            |
| --------- | ---------------------------------------------------------- |
| Location  | `packages/risk`                                            |
| Kind      | package                                                    |
| Status    | In progress                                                |
| Milestone | AI-lane groundwork (Phase 1b); no roadmap milestone number |

## Requirements covered

| ID         | Status | Tests                                                                            |
| ---------- | ------ | -------------------------------------------------------------------------------- |
| FR-RISK-01 | Done   | `src/score.test.ts`, `apps/cli/test/delta.test.ts`                               |
| FR-RISK-02 | Done   | `src/score.test.ts`, `apps/cli/test/delta.test.ts`                               |
| FR-RISK-03 | Done   | `src/score.test.ts`, `apps/cli/src/delta.test.ts`, `apps/cli/test/delta.test.ts` |

## Public API

- `rankChange(input)`: returns `{ lineRangesKnown, truncated, functions, areas }`.
- `MAX_FUNCTIONS` (50), `MAX_AREAS` (20): what is kept; the rest is cut and `truncated` says so.
- Types `RiskInput`, `RiskResult`.

## The signals

| Signal             | Points                                                                                | Fact behind it                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `route_reachable`  | 10                                                                                    | A route entry point reaches the function in the call graph                                                            |
| `public_route`     | 15 when marked public; 8 when no guard was found (not found is not proof of none)     | That route is marked public, or no guard was found on it                                                              |
| `has_finding`      | block 40, warn 20, info 5                                                             | A finding sits in the function; one that was already there counts half                                                |
| `taint_sink_here`  | 15                                                                                    | A taint path ends in the function                                                                                     |
| `fan_in`           | 1 per caller, at most 10                                                              | Distinct callers in shipped code (tests do not count)                                                                 |
| `facts_diff`       | lost guard / made public 25, new route 10, newly reachable 10, signature 8, callers 4 | The facts diff names this function or its route                                                                       |
| `hygiene_discount` | minus the positive total                                                              | The file is under a test, fixture, mock or generated path word (`test`, `spec`, `fixtures`, `generated`, `.min.` ...) |

The weights are a first guess kept in one table (`POINTS`, `DIFF_POINTS` in `score.ts`). They are not yet tuned on labelled fixtures; do that with `bench/` before relying on the order of close scores. `writes_state` (from the handoff) is not implemented: nothing in the facts says a function writes to a database yet, and a name would be a guess.

"Changed" means the function's lines overlap the change's line ranges (`git diff -U0`). When the ranges are not available (for example a change scanned through the GitHub App before it passes hunks), every function in a changed file counts and `lineRangesKnown` is false.

## Dependencies

- `@kawal/adapter-sdk`: entry point type.
- `@kawal/core`: `compareStrings` and the generated types.
- `@kawal/facts-diff`: `reachedFrom`, the same route-to-function walk the diff uses.
