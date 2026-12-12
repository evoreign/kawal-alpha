// Public API of @kawal/adapter-generic. Export only what other packages need; everything else stays internal.
export { createGenericAdapter } from './adapter.ts';
export { genericDependencies } from './dependencies.ts';
export { comparePep440, normalizePypiName } from './pep440.ts';
