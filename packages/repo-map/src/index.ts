// Public API of @kawal/repo-map. Export only what other packages need; everything else stays internal.
export { buildRepoMap, MAX_DEPENDENCIES, MAX_HUBS, MAX_MODULES, MAX_SINKS } from './map.ts';
export type { RepoMapInput } from './map.ts';
