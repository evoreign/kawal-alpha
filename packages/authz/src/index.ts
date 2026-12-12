// Public API of @kawal/authz. Export only what other packages need; everything else stays internal.
export {
  findMissingGuards,
  findMissingRoleChecks,
  routeFindings,
  routeFindingsWithOrigin,
} from './missing-guards.ts';
export type { MissingGuard, RouteFindingsInput, RouteFindingsOrigin } from './missing-guards.ts';
export { findRemovedGuards, sameRoute } from './removed-guards.ts';
export type { RemovedGuard } from './removed-guards.ts';
