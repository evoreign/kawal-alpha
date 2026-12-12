// Public API of @kawal/adapter-host. Export only what other packages need; everything else stays internal.
export { AdapterConnection } from './connection.ts';
export type { AdapterMethodParams } from './connection.ts';
export { checkDetection } from './detection.ts';
export { launchProcessAdapter } from './process-adapter.ts';
export type { ProcessAdapter, ProcessAdapterSpec } from './process-adapter.ts';
export { selectAdapters } from './select.ts';
export type { SelectedAdapter } from './select.ts';
