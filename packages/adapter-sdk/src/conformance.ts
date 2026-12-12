import { compareStrings, validateAdapterResult } from '@kawal/core';
import type { Detection, LineRange } from '@kawal/core';

import { isProtocolCompatible, PROTOCOL_VERSION } from './adapter.ts';
import type { LanguageAdapter } from './adapter.ts';

/** One slice the adapter must normalize, with a variant whose code on those lines differs. */
export interface ConformanceSample {
  readonly path: string;
  readonly source: string;
  readonly range: LineRange;
  /** Same file with the code in `range` changed; its normalized slice must differ. */
  readonly changedSource: string;
  /**
   * Lines to insert above the code for the line-shift check. Default: three blank lines. Use a
   * language comment when blank lines aren't neutral.
   */
  readonly shiftPrefix?: string;
}

/** Inputs for the kit: a file listing and slices in the adapter's language. */
export interface ConformanceFixture {
  readonly files: readonly string[];
  /** If given, `detect` must own exactly these files. */
  readonly expectedFiles?: readonly string[];
  readonly samples: readonly ConformanceSample[];
}

/** A failed check. `check` is a stable ID such as `normalize.line-shift`. */
export interface ConformanceIssue {
  readonly check: string;
  readonly message: string;
}

/**
 * Runs the conformance kit (ARCHITECTURE §7.4, FR-LANG-07) and returns every failed check, in a
 * fixed order; an empty list means the adapter passes. M0 covers identity and protocol version,
 * schema-valid output, determinism, detection rules, and fingerprint stability (line shifts, CRLF,
 * sensitivity to code changes, range checks). Per-tier fixture checks come with their providers.
 * It is framework-free: adapters call it from their own tests, e.g.
 * `expect(await checkConformance(adapter, fixture)).toEqual([])`.
 */
export async function checkConformance(
  adapter: LanguageAdapter,
  fixture: ConformanceFixture,
): Promise<readonly ConformanceIssue[]> {
  const issues: ConformanceIssue[] = [];
  const fail = (check: string, message: string): void => {
    issues.push({ check, message });
  };
  const attempt = async (check: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      fail(check, `threw: ${describeError(error)}`);
    }
  };

  await attempt('identity', () => {
    checkIdentity(adapter, fail);
    return Promise.resolve();
  });
  await attempt('detect', () => checkDetect(adapter, fixture, fail));
  if (fixture.samples.length === 0) {
    fail('fixture', 'the fixture needs at least one normalization sample.');
  }
  for (const [index, sample] of fixture.samples.entries()) {
    await attempt(`normalize[${String(index)}]`, () => checkSample(adapter, sample, index, fail));
  }
  return issues;
}

type Fail = (check: string, message: string) => void;

function checkIdentity(adapter: LanguageAdapter, fail: Fail): void {
  const { id, version, protocolVersion } = adapter;
  const result = validateAdapterResult('initialize', {
    id,
    version,
    protocolVersion,
    coverage: adapter.coverage(),
  });
  if (!result.ok) {
    fail('identity.schema', formatIssues(result.error));
  }
  if (!isProtocolCompatible(protocolVersion, PROTOCOL_VERSION)) {
    fail(
      'identity.protocol',
      `protocol ${protocolVersion} is not compatible with ${PROTOCOL_VERSION}.`,
    );
  }
}

async function checkDetect(
  adapter: LanguageAdapter,
  fixture: ConformanceFixture,
  fail: Fail,
): Promise<void> {
  const files = [...fixture.files];
  const first = await adapter.detect({ files });
  const result = validateAdapterResult('detect', first);
  if (!result.ok) {
    fail('detect.schema', formatIssues(result.error));
    return;
  }
  const known = new Set(files);
  const foreign = first.files.filter((file) => !known.has(file));
  if (foreign.length > 0) {
    fail('detect.subset', `owns files that are not in the snapshot: ${foreign.join(', ')}.`);
  }
  for (const key of ['files', 'ecosystems'] as const) {
    if (!isSortedUnique(first[key])) {
      fail('detect.sorted', `${key} must be sorted and free of duplicates.`);
    }
  }
  if (!same(await adapter.detect({ files }), first)) {
    fail('detect.deterministic', 'two runs on the same snapshot returned different results.');
  }
  if (!same(await adapter.detect({ files: files.toReversed() }), first)) {
    fail('detect.order-independent', 'the result depends on the order of the file listing.');
  }
  if (fixture.expectedFiles !== undefined) {
    const expected = fixture.expectedFiles.toSorted(compareStrings);
    if (!same(first.files, expected)) {
      fail(
        'detect.expected',
        `owned ${JSON.stringify(first.files)}, expected ${JSON.stringify(expected)}.`,
      );
    }
  }
}

async function checkSample(
  adapter: LanguageAdapter,
  sample: ConformanceSample,
  index: number,
  fail: Fail,
): Promise<void> {
  const check = (name: string): string => `normalize[${String(index)}].${name}`;
  const { path, source, range } = sample;
  const base = await adapter.normalizeSlice({ path, source, range });

  if ((await adapter.normalizeSlice({ path, source, range })) !== base) {
    fail(check('deterministic'), 'two runs returned different text.');
  }

  const prefix = sample.shiftPrefix ?? '\n\n\n';
  const shift = prefix.split('\n').length - 1;
  const shifted = await adapter.normalizeSlice({
    path,
    source: prefix + source,
    range: { startLine: range.startLine + shift, endLine: range.endLine + shift },
  });
  if (shifted !== base) {
    fail(check('line-shift'), 'inserting lines above the slice changed its normalized text.');
  }

  const crlf = await adapter.normalizeSlice({
    path,
    source: source.replace(/\r?\n/g, '\r\n'),
    range,
  });
  if (crlf !== base) {
    fail(check('crlf'), 'CRLF line endings changed the normalized text.');
  }

  const changed = await adapter.normalizeSlice({ path, source: sample.changedSource, range });
  if (changed === base) {
    fail(check('sensitive'), 'changing the code in the slice did not change its normalized text.');
  }

  const lineCount = source.split(/\r?\n/).length;
  const pastEnd = { startLine: lineCount + 1, endLine: lineCount + 1 };
  // `then` also catches an adapter that throws synchronously instead of rejecting.
  const rejected = await Promise.resolve()
    .then(() => adapter.normalizeSlice({ path, source, range: pastEnd }))
    .then(
      () => false,
      () => true,
    );
  if (!rejected) {
    fail(check('range'), 'a range past the end of the file was accepted.');
  }
}

function isSortedUnique(values: readonly string[]): boolean {
  return values.every((value, i) => i === 0 || compareStrings(values[i - 1] ?? '', value) < 0);
}

function same(a: Detection | readonly string[], b: Detection | readonly string[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function formatIssues(issues: readonly { path: string; message: string }[]): string {
  return issues.map((issue) => `${issue.path || '/'} ${issue.message}`).join('; ');
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
