# @kawal/reachability

Language-neutral reachability over the call graph: which route handlers can reach a finding, and what that does to its score.

|           |                                                                                  |
| --------- | -------------------------------------------------------------------------------- |
| Location  | `packages/reachability`                                                          |
| Kind      | package                                                                          |
| Status    | In progress (M2): routes to code findings and to vulnerable dependency functions |
| Milestone | M2 (FR-REACH-01..03)                                                             |

## Requirements covered

| ID          | Status  | Tests                                                                                                                                                                 |
| ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-REACH-02 | Partial | `src/dep-reach.test.ts` (reachable, possibly reachable, never unreachable, the shipped catalogs); `apps/cli/test/fixtures.test.ts` (Express fixture: lodash template) |
| FR-REACH-03 | Done    | `src/dep-reach.test.ts` (no data or no use found stays unknown)                                                                                                       |
| FR-REACH-01 | Partial | `src/reach.test.ts`; `adapters/js-ts/src/call-graph.test.ts` (the graph); `apps/cli/test/fixtures.test.ts` (NestJS)                                                   |

FR-REACH-02 is partial: the vulnerable functions come from a small hand-written catalog (npm and PyPI, about a dozen advisories) and from the advisories of the snapshot that list their own (Go), not yet from a database (M5).

## Public API

- `applyReachability({ findings, graphs, analyzer })`: for each code (`taint`) finding, finds the
  route handlers that can call the function the finding is in, and re-scores it: reachability
  `reachable`, exposure `unauthenticated` when any route reaching it has no guard (and is not marked
  public), else `authenticated`. The routes and the call chain are added to its evidence as
  `reachability.route`. Fingerprints and IDs don't change. A finding no known route reaches is left
  as it was: the graph holds only calls that can be resolved without types, so "no route found"
  means unknown, never "unreachable". The search goes at most 25 calls up and records at most 5 routes.

- `applyDependencyReach({ findings, graphs, symbols, advisories?, analyzer })`, `DependencyReachInput` (FR-REACH-02): for a dependency finding whose advisory is in the vulnerable-symbols data (`rules/js-ts/vuln-symbols.yaml`, `rules/python/vuln-symbols.yaml`), or that lists its own vulnerable functions in the snapshot (`advisories` looks up a package's advisories; Go's do), finds the application's calls into that package (`externals` of the call graph). Reached by a route handler: `reachable`, scored for the route's guards, with the vulnerable call, the route and the chain in the evidence (`reachability.dependency`). Called but no route known to reach it: `possibly_reachable`. Otherwise left `unknown`: never `unreachable`, since a transitive dependency or code the graph can't follow may still call the function (FR-REACH-03), and so do advisories with no entry.
- `parseVulnSymbols(text, source)`, `VulnSymbolEntry`: reads a vulnerable-symbols file; a malformed entry throws `VULN_SYMBOLS_INVALID` naming it.
- `summarizeCallGraph(graphs, limits?)`, `DEFAULT_LIMITS`, `GraphLimits`, `GraphSummary`: the adapters' graphs as one sorted summary for the scan result (`facts.callGraph`): functions (with their `params` when the adapter records them), calls, route entry points, and calls into packages (`externals`). Over the limits (5000 functions, 20000 calls by default) it keeps the functions a route handler can call first, then the rest in ID order, and sets `truncated`.

## Dependencies

- `@kawal/adapter-sdk`: the `CallGraph` types.
- `@kawal/core`: scoring and finding types, errors.
- `yaml`: reading the vulnerable-symbols files.
