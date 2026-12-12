// Public API of @kawal/core. Export only what other packages need; everything else stays internal.
export { toCanonicalJson } from './canonical-json.ts';
export type { JsonValue } from './canonical-json.ts';
export { fixedClock } from './clock.ts';
export type { Clock } from './clock.ts';
export { byStringKey, compareNumbers, compareStrings } from './compare.ts';
export { isKawalError, KawalError } from './errors.ts';
export type { KawalErrorOptions } from './errors.ts';
export { hashCanonical, sha256Hex } from './hash.ts';
export { silentLogger } from './logger.ts';
export type { LogFields, Logger } from './logger.ts';
export { err, ok } from './result.ts';
export type { Err, Ok, Result } from './result.ts';
export {
  validateAdapterMessage,
  validateAdapterResult,
  validateAdvisorySnapshotLine,
  validateExploitLine,
  validateAdvisorySnapshotManifest,
  validateConfig,
  validateFinding,
  validateFixtureExpectations,
  validateGitleaksReport,
  validateOpengrepReport,
  validateScanResult,
} from './schema-validation.ts';
export type { AdapterMethod, AdapterMethodResults, SchemaIssue } from './schema-validation.ts';
export type * from './generated/adapter-protocol.ts';
export type * from './generated/advisory-snapshot.ts';
export type * from './generated/config.ts';
export type * from './generated/finding.ts';
export type * from './generated/fixture-expectations.ts';
export type * from './generated/gitleaks-report.ts';
export type * from './generated/opengrep-report.ts';
export type * from './generated/scan-result.ts';
export {
  computeFingerprint,
  computeLegacyDependencyFingerprint,
  computeRenameKey,
  DEPENDENCY_FINGERPRINT_VERSION,
  fingerprintAliases,
  FINGERPRINT_VERSION,
} from './fingerprint.ts';
export type { FingerprintInput } from './fingerprint.ts';
export { isRepoPath } from './paths.ts';
export { hygieneReason, isHygienePath, shippedCallers } from './hygiene.ts';
export { stripHiddenChars } from './hidden-text.ts';
export type { HiddenKind, HiddenText } from './hidden-text.ts';
export { normalizeLineEndings, sliceLines, whitespaceNormalizer } from './normalizer.ts';
export type { CodeNormalizer, LineRange, SliceInput } from './normalizer.ts';
export { DEFAULT_CONFIG, hashConfig, parseConfig } from './config.ts';
export { filterPaths, matchesGlob } from './glob.ts';
export { applyGate, blocksScan, gateIssues, parseGateExpression } from './gate.ts';
export type { GateExpression } from './gate.ts';
export { cvss31BaseScore, cweDefaultBase, scoreRisk } from './scoring.ts';
export type { RiskInputs } from './scoring.ts';
export { analyzerOfKind } from './analyzer-of-kind.ts';
