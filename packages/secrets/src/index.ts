// Public API of @kawal/secrets. Export only what other packages need; everything else stays internal.
export type { GitleaksTool } from './gitleaks.ts';
export { scanSecrets } from './scan.ts';
export type { SecretScan, SecretScanInput } from './scan.ts';
