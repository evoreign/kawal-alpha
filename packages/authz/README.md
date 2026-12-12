# @kawal/authz

Access-control checks over the routes adapters extract: a route missing the guard its sibling routes share.

|           |                                                                     |
| --------- | ------------------------------------------------------------------- |
| Location  | `packages/authz`                                                    |
| Kind      | package                                                             |
| Status    | In progress (M3): missing-guard anomaly and removed-guard diff done |
| Milestone | M3 (FR-AUTH-01..05)                                                 |

## Requirements covered

| ID         | Status  | Tests                                                                                                                                                |
| ---------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| FR-AUTH-05 | Done    | `src/missing-guards.test.ts` (removed, swapped, made public); `apps/cli/test/delta.test.ts` (a real git change that drops a guard)                   |
| FR-AUTH-04 | Done    | `src/missing-guards.test.ts`; `apps/cli/test/fixtures.test.ts` (the Express and NestJS fixtures each have one unguarded route, recall and precision) |
| FR-AUTH-01 | Partial | `adapters/js-ts/src/routes.test.ts` (Express and NestJS routes, guards); this package only consumes the routes                                       |

## Public API

- `findMissingGuards(routes)`, `MissingGuard`: the routes (`Route`, from `@kawal/adapter-sdk`) that have no
  guard at all while every other route in their router or controller shares one. Deliberately
  narrow: a group needs at least two other routes; public routes, `OPTIONS` and `HEAD` routes, and
  open-looking paths (`/login`, `/health`, `/webhooks`, ...) are neither flagged nor compared with; a
  route with a guard of its own is never flagged.
- `findMissingRoleChecks(routes)`: action routes (POST, PUT, PATCH, DELETE on `/:id/<word>`) with no role or permission check while at least two other action routes in the same router all have one (`authz.missing-role-check`). It catches a copied action that lost its `requireRole(...)` line but still has a login check.
- `findRemovedGuards(base, head)`, `RemovedGuard`: routes of a change that lost a guard they had at
  the merge base, or were marked public (FR-AUTH-05). Routes are matched by router or controller,
  method, and path; a new, deleted, or moved route has no counterpart and is skipped. A swapped
  guard counts as lost.
- `sameRoute(a, b)`: whether two routes are the same route across a change (same router or
  controller, method, and path).
- `routeFindings(input)`, `RouteFindingsInput`: the missing-guard findings as `kind: authz` findings
  (CWE-862), plus, with `baseRoutes`, the removed-guard ones (`authz.guard-removed`, titled "Route
  lost a guard" or "Route made public"), sorted by fingerprint. A route reported as having lost a
  guard is not also reported as missing one. The fingerprint hashes the rule, the normalized
  registration line (not the handler body) and the router or controller, never line numbers. The
  score uses the CWE default with `unauthenticated` exposure (`authenticated` for a removed guard
  when the route still has another guard) and `possibly_reachable` reachability, because the
  comparison is a heuristic: the default tier is `warn`, not `block`.

## Dependencies

- `@kawal/adapter-sdk`: the `Route` type.
- `@kawal/core`: fingerprints, scoring, finding types.
