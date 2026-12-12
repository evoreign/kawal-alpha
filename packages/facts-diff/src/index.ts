// Public API of @kawal/facts-diff. Export only what other packages need; everything else stays internal.
export { diffFacts, MAX_ENTRIES, reachedFrom } from './diff.ts';
export type { DiffInput, DiffSide, FactsDiff, FactsDiffKind } from './diff.ts';
