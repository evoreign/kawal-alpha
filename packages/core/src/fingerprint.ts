import type { JsonValue } from './canonical-json.ts';
import { compareStrings } from './compare.ts';
import { KawalError } from './errors.ts';
import { hashCanonical } from './hash.ts';
import { isRepoPath } from './paths.ts';

/**
 * Bump when a formula below changes. Old and new fingerprints then never collide, and the
 * change is visible in review: every open finding would be reported as new.
 */
export const FINGERPRINT_VERSION = 1;

/**
 * Dependency findings are at version 2: the manifest or lockfile that declares the package is
 * part of the fingerprint, so two lockfiles with the same vulnerable package are two findings.
 * Version 1 (package + advisory) is still computed, as `legacyFingerprint` in the evidence, so the
 * control plane can carry ignores and comments over (`computeLegacyDependencyFingerprint`).
 */
export const DEPENDENCY_FINGERPRINT_VERSION = 2;

/**
 * What identifies a finding, per kind (ARCHITECTURE §4.4). Fingerprints never include line
 * numbers, so inserting lines above a finding keeps its fingerprint (FR-COST-03). Code slices
 * must already be normalized by the adapter's `CodeNormalizer`.
 */
export type FingerprintInput =
  | {
      readonly kind: 'dep_cve';
      readonly ecosystem: string;
      readonly packageName: string;
      readonly advisoryId: string;
      /** The manifest or lockfile that declares the package (the finding's reported file). */
      readonly manifest: string;
      /** Canonical symbol ID of the entry point on the reachability path, if any. */
      readonly entryPoint?: string;
    }
  | {
      readonly kind: 'taint' | 'authz';
      readonly ruleId: string;
      readonly normalizedSource: string;
      readonly normalizedSink: string;
      readonly sinkSymbol: string;
    }
  | {
      readonly kind: 'secret';
      readonly secretType: string;
      readonly file: string;
      /** SHA-256 (hex) of the secret value. The raw value never reaches this function. */
      readonly secretValueHash: string;
    }
  | {
      /**
       * `bug` is identified like infrastructure: the rule, the file, and the normalized matched
       * lines (`resourceId`) stand in for a resource Opengrep doesn't name.
       */
      readonly kind: 'iac' | 'ci_workflow' | 'bug' | 'prompt_injection';
      readonly ruleId: string;
      readonly file: string;
      readonly resourceId: string;
    }
  | {
      readonly kind: 'supply_chain';
      readonly ecosystem: string;
      readonly packageName: string;
      readonly version: string;
      readonly signal: string;
    }
  | {
      readonly kind: 'chain';
      readonly templateId: string;
      readonly memberFingerprints: readonly string[];
    };

/**
 * The older fingerprints a finding stands for, from its evidence: its version-1 fingerprint
 * (`legacyFingerprint`, dependencies) and the fingerprint it had before its file was renamed
 * (`renamedFrom`). Ignores and comments recorded under them belong to this finding.
 */
export function fingerprintAliases(finding: {
  readonly fingerprint: string;
  readonly evidence: readonly { readonly data: unknown }[];
}): string[] {
  const data = finding.evidence[0]?.data as
    { legacyFingerprint?: unknown; renamedFrom?: { fingerprint?: unknown } } | undefined;
  const found = [data?.legacyFingerprint, data?.renamedFrom?.fingerprint].filter(
    (value): value is string => typeof value === 'string' && SHA256_HEX.test(value),
  );
  return [...new Set(found)].filter((fingerprint) => fingerprint !== finding.fingerprint);
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Computes a finding's fingerprint: SHA-256 (hex) of its identifying fields in canonical JSON.
 * Only the fields declared above are hashed, so extra properties on the input (locations, etc.)
 * never change it.
 */
export function computeFingerprint(input: FingerprintInput): string {
  return hashCanonical(identifyingFields(input));
}

/**
 * The version-1 fingerprint of a dependency finding (package + advisory, no manifest). Every
 * version-2 dependency finding carries it as `legacyFingerprint`, so ignores and comments recorded
 * before version 2 can be found again. Remove with the migration code, 90 days after release.
 */
export function computeLegacyDependencyFingerprint(input: {
  readonly ecosystem: string;
  readonly packageName: string;
  readonly advisoryId: string;
  readonly entryPoint?: string;
}): string {
  return hashCanonical({
    kind: 'dep_cve',
    ecosystem: input.ecosystem,
    packageName: input.packageName,
    advisoryId: input.advisoryId,
    entryPoint: input.entryPoint,
    v: 1,
  });
}

/**
 * What a finding would keep if only its file changed (a rename): the fingerprint's inputs without
 * the path. Two findings of one kind with the same key, at an old and a new path, are the same
 * finding moved. Undefined for kinds whose fingerprint has no file.
 */
export function computeRenameKey(input: FingerprintInput): string | undefined {
  switch (input.kind) {
    case 'secret':
      requireHash(input.secretValueHash, 'secretValueHash');
      return hashCanonical({
        kind: input.kind,
        secretType: input.secretType,
        secretValueHash: input.secretValueHash,
        rename: true,
      });
    case 'iac':
    case 'ci_workflow':
    case 'bug':
    case 'prompt_injection':
      return hashCanonical({
        kind: input.kind,
        ruleId: input.ruleId,
        resourceId: input.resourceId,
        rename: true,
      });
    case 'taint':
      // A taint finding's sink symbol is its file (`sinkSymbol: file` in the taint package).
      return hashCanonical({
        kind: input.kind,
        ruleId: input.ruleId,
        normalizedSource: input.normalizedSource,
        normalizedSink: input.normalizedSink,
        rename: true,
      });
    case 'authz':
    case 'dep_cve':
    case 'supply_chain':
    case 'chain':
      return undefined;
  }
}

function identifyingFields(input: FingerprintInput): JsonValue {
  const v = FINGERPRINT_VERSION;
  switch (input.kind) {
    case 'dep_cve':
      return {
        kind: input.kind,
        ecosystem: input.ecosystem,
        packageName: input.packageName,
        advisoryId: input.advisoryId,
        manifest: input.manifest,
        entryPoint: input.entryPoint,
        v: DEPENDENCY_FINGERPRINT_VERSION,
      };
    case 'taint':
    case 'authz':
      return {
        kind: input.kind,
        ruleId: input.ruleId,
        normalizedSource: input.normalizedSource,
        normalizedSink: input.normalizedSink,
        sinkSymbol: input.sinkSymbol,
        v,
      };
    case 'secret':
      requireHash(input.secretValueHash, 'secretValueHash');
      requirePosixPath(input.file);
      return {
        kind: input.kind,
        secretType: input.secretType,
        file: input.file,
        secretValueHash: input.secretValueHash,
        v,
      };
    case 'iac':
    case 'ci_workflow':
    case 'bug':
    case 'prompt_injection':
      requirePosixPath(input.file);
      return {
        kind: input.kind,
        ruleId: input.ruleId,
        file: input.file,
        resourceId: input.resourceId,
        v,
      };
    case 'supply_chain':
      return {
        kind: input.kind,
        ecosystem: input.ecosystem,
        packageName: input.packageName,
        version: input.version,
        signal: input.signal,
        v,
      };
    case 'chain':
      for (const member of input.memberFingerprints) {
        requireHash(member, 'memberFingerprints');
      }
      // Member order must not matter.
      return {
        kind: input.kind,
        templateId: input.templateId,
        memberFingerprints: [...new Set(input.memberFingerprints)].sort(compareStrings),
        v,
      };
  }
}

function requireHash(value: string, field: string): void {
  if (!SHA256_HEX.test(value)) {
    throw new KawalError(
      'FINGERPRINT_INPUT_INVALID',
      `${field} must be a lowercase SHA-256 hex string.`,
    );
  }
}

/** A path has exactly one spelling: `src/a.ts`, never `./src/a.ts`, `src//a.ts`, or `C:/src/a.ts`. */
function requirePosixPath(file: string): void {
  if (!isRepoPath(file)) {
    throw new KawalError(
      'FINGERPRINT_INPUT_INVALID',
      'file must be a repository-relative POSIX path (no backslashes, drive letters, leading or doubled slashes, or "." / ".." segments).',
    );
  }
}
