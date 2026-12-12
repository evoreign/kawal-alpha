// Public API of @kawal/taint. Export only what other packages need; everything else stays internal.
export type { FileOwner } from './findings.ts';
export type { OpengrepTool } from './opengrep.ts';
export { scanTaint } from './scan.ts';
export type { TaintScan, TaintScanInput } from './scan.ts';
