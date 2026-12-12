// Public API of @kawal/reachability. Export only what other packages need; everything else stays internal.
export { applyDependencyReach } from './dep-reach.ts';
export type { DependencyReachInput } from './dep-reach.ts';
export { applyReachability } from './reach.ts';
export type { ReachInput } from './reach.ts';
export { DEFAULT_LIMITS, summarizeCallGraph } from './summary.ts';
export type { GraphLimits, GraphSummary } from './summary.ts';
export { parseVulnSymbols } from './vuln-symbols.ts';
export type { VulnSymbolEntry } from './vuln-symbols.ts';
