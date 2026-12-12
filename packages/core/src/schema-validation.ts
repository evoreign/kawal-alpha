import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';

import adapterProtocolSchema from './generated/adapter-protocol.schema.json' with { type: 'json' };
import advisorySnapshotSchema from './generated/advisory-snapshot.schema.json' with { type: 'json' };
import configSchema from './generated/config.schema.json' with { type: 'json' };
import findingSchema from './generated/finding.schema.json' with { type: 'json' };
import fixtureExpectationsSchema from './generated/fixture-expectations.schema.json' with { type: 'json' };
import gitleaksReportSchema from './generated/gitleaks-report.schema.json' with { type: 'json' };
import opengrepReportSchema from './generated/opengrep-report.schema.json' with { type: 'json' };
import scanResultSchema from './generated/scan-result.schema.json' with { type: 'json' };
import { compareStrings } from './compare.ts';
import { gateIssues } from './gate.ts';
import type {
  AdapterMessage,
  Detection,
  InitializeResult,
  NormalizeSliceResult,
} from './generated/adapter-protocol.ts';
import type {
  AdvisorySnapshotManifest,
  ExploitLine,
  SnapshotLine,
} from './generated/advisory-snapshot.ts';
import type { KawalConfig } from './generated/config.ts';
import type { Finding } from './generated/finding.ts';
import type { FixtureExpectations } from './generated/fixture-expectations.ts';
import type { GitleaksReport } from './generated/gitleaks-report.ts';
import type { OpengrepReport } from './generated/opengrep-report.ts';
import type { ScanResult } from './generated/scan-result.ts';
import { err, ok } from './result.ts';
import type { Result } from './result.ts';

/** One reason a document doesn't match its schema. `path` is a JSON Pointer ("" = the root). */
export interface SchemaIssue {
  readonly path: string;
  readonly message: string;
}

// Strict mode catches mistakes in our own schemas; union types ("number or string") are intended.
const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
// `tsType` tells the type generator which TS type a cross-schema reference has; Ajv ignores it.
ajv.addKeyword({ keyword: 'tsType', schemaType: 'string' });
const validators = {
  config: ajv.compile<KawalConfig>(configSchema),
  finding: ajv.compile<Finding>(findingSchema),
  // After finding: it references the Finding schema by $id.
  scanResult: ajv.compile<ScanResult>(scanResultSchema),
  fixtureExpectations: ajv.compile<FixtureExpectations>(fixtureExpectationsSchema),
  adapterMessage: ajv.compile<AdapterMessage>(adapterProtocolSchema),
  advisorySnapshot: ajv.compile<AdvisorySnapshotManifest>(advisorySnapshotSchema),
  gitleaksReport: ajv.compile<GitleaksReport>(gitleaksReportSchema),
  opengrepReport: ajv.compile<OpengrepReport>(opengrepReportSchema),
};

/** A validator for one definition inside an already compiled schema. */
function definitionValidator<T>(schemaId: string, definition: string): ValidateFunction<T> {
  const check = ajv.getSchema<T>(`${schemaId}#/$defs/${definition}`);
  if (check === undefined) {
    throw new Error(`${schemaId} has no "${definition}" definition`);
  }
  return check;
}

const resultValidator = <T>(definition: string): ValidateFunction<T> =>
  definitionValidator<T>(adapterProtocolSchema.$id, definition);

const snapshotLineValidator = definitionValidator<SnapshotLine>(
  advisorySnapshotSchema.$id,
  'SnapshotLine',
);

const exploitLineValidator = definitionValidator<ExploitLine>(
  advisorySnapshotSchema.$id,
  'ExploitLine',
);

/** The result each adapter-protocol method returns. */
export interface AdapterMethodResults {
  initialize: InitializeResult;
  detect: Detection;
  normalizeSlice: NormalizeSliceResult;
  shutdown: null;
}
export type AdapterMethod = keyof AdapterMethodResults;

const resultValidators: {
  readonly [M in AdapterMethod]: ValidateFunction<AdapterMethodResults[M]>;
} = {
  initialize: resultValidator('InitializeResult'),
  detect: resultValidator('Detection'),
  normalizeSlice: resultValidator('NormalizeSliceResult'),
  shutdown: ajv.compile<null>({ type: 'null' }),
};

/**
 * Validates parsed `.kawal.yml` content. Invalid config fails fast with the path to each problem
 * (FR-CFG-01); a non-pinned model such as "latest" is rejected (FR-DEC-10).
 */
/** Validates a config: its schema, then that every gate expression parses (FR-CFG-01, FR-PRIO-02). */
export function validateConfig(data: unknown): Result<KawalConfig, readonly SchemaIssue[]> {
  const checked = validate(validators.config, data);
  if (!checked.ok) {
    return checked;
  }
  const issues = gateIssues(checked.value);
  return issues.length === 0 ? checked : err(issues);
}

/** Validates a Finding, e.g. adapter or runner output crossing a trust boundary. */
export function validateFinding(data: unknown): Result<Finding, readonly SchemaIssue[]> {
  return validate(validators.finding, data);
}

/** Validates a scan result before it is written or posted. */
export function validateScanResult(data: unknown): Result<ScanResult, readonly SchemaIssue[]> {
  return validate(validators.scanResult, data);
}

/** Validates a fixture's answer key: the `expected.json` in each fixture folder. */
export function validateFixtureExpectations(
  data: unknown,
): Result<FixtureExpectations, readonly SchemaIssue[]> {
  return validate(validators.fixtureExpectations, data);
}

/** Validates a gitleaks JSON report: third-party tool output, read inside the analyze stage. */
export function validateGitleaksReport(
  data: unknown,
): Result<GitleaksReport, readonly SchemaIssue[]> {
  return validate(validators.gitleaksReport, data);
}

/** Validates an Opengrep JSON report: third-party tool output, read inside the analyze stage. */
export function validateOpengrepReport(
  data: unknown,
): Result<OpengrepReport, readonly SchemaIssue[]> {
  return validate(validators.opengrepReport, data);
}

/** Validates an advisory snapshot's manifest.json, read from disk. */
export function validateAdvisorySnapshotManifest(
  data: unknown,
): Result<AdvisorySnapshotManifest, readonly SchemaIssue[]> {
  return validate(validators.advisorySnapshot, data);
}

/** Validates one line of an advisory snapshot's data file, read from disk. */
export function validateAdvisorySnapshotLine(
  data: unknown,
): Result<SnapshotLine, readonly SchemaIssue[]> {
  return validate(snapshotLineValidator, data);
}

/** Validates one line of an advisory snapshot's exploit data file (KEV and EPSS), read from disk. */
export function validateExploitLine(data: unknown): Result<ExploitLine, readonly SchemaIssue[]> {
  return validate(exploitLineValidator, data);
}

/** Validates one JSON-RPC message from or to an out-of-process adapter (ARCHITECTURE §7.3). */
export function validateAdapterMessage(
  data: unknown,
): Result<AdapterMessage, readonly SchemaIssue[]> {
  return validate(validators.adapterMessage, data);
}

/**
 * Validates a response's result against the method its request named. Adapter output crosses a
 * trust boundary, so the host checks every result before using it.
 */
export function validateAdapterResult<M extends AdapterMethod>(
  method: M,
  data: unknown,
): Result<AdapterMethodResults[M], readonly SchemaIssue[]> {
  return validate(resultValidators[method], data);
}

function validate<T>(check: ValidateFunction<T>, data: unknown): Result<T, readonly SchemaIssue[]> {
  if (check(data)) {
    return ok(data);
  }
  const issues = (check.errors ?? []).map((error) => ({
    path: error.instancePath,
    message: describe(error.message, error.params),
  }));
  // Deterministic order regardless of how the validator walked the document.
  const unique = new Map(issues.map((issue) => [`${issue.path}\u0000${issue.message}`, issue]));
  return err(
    [...unique.values()].toSorted(
      (a, b) => compareStrings(a.path, b.path) || compareStrings(a.message, b.message),
    ),
  );
}

function describe(message: string | undefined, params: Record<string, unknown>): string {
  const base = message ?? 'is invalid';
  const extra = params.additionalProperty;
  return typeof extra === 'string' ? `${base}: "${extra}"` : base;
}
