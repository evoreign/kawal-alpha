// Public API of @kawal/injection. Export only what other packages need; everything else stays internal.
export { detectInjection } from './detect.ts';
export type { InjectionHit, InjectionKind } from './detect.ts';
export { MAX_FILE_BYTES, scanInjection } from './scan.ts';
export type { InjectionScanInput } from './scan.ts';
