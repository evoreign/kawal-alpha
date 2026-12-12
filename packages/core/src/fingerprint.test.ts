import { describe, expect, it } from 'vitest';

import { isKawalError } from './errors.ts';
import { computeFingerprint } from './fingerprint.ts';
import type { FingerprintInput } from './fingerprint.ts';
import { sha256Hex } from './hash.ts';
import { normalizeLineEndings, whitespaceNormalizer } from './normalizer.ts';

const HEX = /^[0-9a-f]{64}$/;
const taint: FingerprintInput = {
  kind: 'taint',
  ruleId: 'js-ts.sql.raw-query',
  normalizedSource: 'req . body . id',
  normalizedSink: 'client . query ( sql )',
  sinkSymbol: 'npm:pg@8.11.0/lib/client.js#Client.query',
};

describe('FR-COST-03: fingerprints are stable and independent of line numbers', () => {
  it('is a SHA-256 hex string and identical across runs', () => {
    expect(computeFingerprint(taint)).toMatch(HEX);
    expect(computeFingerprint(taint)).toBe(computeFingerprint({ ...taint }));
  });

  it('changes when the vulnerable code changes', () => {
    const changedSink = { ...taint, normalizedSink: 'client . query ( sql , params )' };
    expect(computeFingerprint(changedSink)).not.toBe(computeFingerprint(taint));
  });

  it('separates kinds that share field values', () => {
    expect(computeFingerprint({ ...taint, kind: 'authz' })).not.toBe(computeFingerprint(taint));
  });

  it('ignores the order of chain members and duplicates', () => {
    const a = sha256Hex('a');
    const b = sha256Hex('b');
    const first = computeFingerprint({
      kind: 'chain',
      templateId: 'chain.x',
      memberFingerprints: [a, b],
    });
    const second = computeFingerprint({
      kind: 'chain',
      templateId: 'chain.x',
      memberFingerprints: [b, a, b],
    });
    expect(first).toBe(second);
  });

  it('covers every finding kind with distinct fingerprints', () => {
    const inputs: FingerprintInput[] = [
      {
        kind: 'dep_cve',
        ecosystem: 'npm',
        packageName: 'lodash',
        advisoryId: 'GHSA-xxxx',
        manifest: 'package.json',
      },
      taint,
      { kind: 'secret', secretType: 'aws-key', file: 'src/a.ts', secretValueHash: sha256Hex('k') },
      { kind: 'iac', ruleId: 'CKV_K8S_1', file: 'k8s/pod.yaml', resourceId: 'Pod/web' },
      {
        kind: 'bug',
        ruleId: 'js-ts.bug.nan-comparison',
        file: 'src/a.ts',
        resourceId: 'x === NaN',
      },
      {
        kind: 'ci_workflow',
        ruleId: 'prt-checkout',
        file: '.github/workflows/ci.yml',
        resourceId: 'job/build',
      },
      {
        kind: 'supply_chain',
        ecosystem: 'npm',
        packageName: 'lodahs',
        version: '1.0.0',
        signal: 'typosquat',
      },
      { kind: 'chain', templateId: 'chain.ssrf_to_cloud_credentials', memberFingerprints: [] },
    ];
    expect(new Set(inputs.map(computeFingerprint)).size).toBe(inputs.length);
  });

  it('hashes only the declared fields, and the caller cannot override the version', () => {
    const withExtras = { ...taint, startLine: 42, file: 'src/a.ts', v: 999 } as FingerprintInput;
    expect(computeFingerprint(withExtras)).toBe(computeFingerprint(taint));
  });

  it.each([
    ['a Windows path', { kind: 'iac', ruleId: 'r', file: 'k8s\\pod.yaml', resourceId: 'x' }],
    ['an absolute path', { kind: 'iac', ruleId: 'r', file: '/k8s/pod.yaml', resourceId: 'x' }],
    ['an empty path', { kind: 'iac', ruleId: 'r', file: '', resourceId: 'x' }],
    [
      'a drive-prefixed path',
      { kind: 'iac', ruleId: 'r', file: 'C:/k8s/pod.yaml', resourceId: 'x' },
    ],
    ['a "./" path', { kind: 'iac', ruleId: 'r', file: './k8s/pod.yaml', resourceId: 'x' }],
    ['a ".." segment', { kind: 'iac', ruleId: 'r', file: 'k8s/../pod.yaml', resourceId: 'x' }],
    ['a doubled slash', { kind: 'iac', ruleId: 'r', file: 'k8s//pod.yaml', resourceId: 'x' }],
    ['a trailing slash', { kind: 'iac', ruleId: 'r', file: 'k8s/', resourceId: 'x' }],
    [
      'a raw secret instead of its hash',
      { kind: 'secret', secretType: 't', file: 'a.ts', secretValueHash: 'hunter2' },
    ],
    ['a non-hash chain member', { kind: 'chain', templateId: 't', memberFingerprints: ['nope'] }],
  ] as [string, FingerprintInput][])('rejects %s', (_label, input) => {
    expect(() => computeFingerprint(input)).toThrow(
      expect.toSatisfy((error: unknown) => isKawalError(error, 'FINGERPRINT_INPUT_INVALID')),
    );
  });
});

describe('FR-COST-03: fallback normalizer (no parser)', () => {
  const before = 'function f(a) {\n  return   db.query(a);\n}\n';
  const shifted = '// new header\n\n\n' + before;

  it('gives the same slice after lines are inserted above', () => {
    const original = whitespaceNormalizer.normalizeSlice({
      path: 'x.go',
      source: before,
      range: { startLine: 2, endLine: 2 },
    });
    const moved = whitespaceNormalizer.normalizeSlice({
      path: 'x.go',
      source: shifted,
      range: { startLine: 5, endLine: 5 },
    });
    expect(moved).toBe(original);
    expect(original).toBe('return db.query(a);');
  });

  it('ignores CRLF line endings and indentation', () => {
    const crlf = before.replace(/\n/g, '\r\n').replace('  return', '\treturn');
    expect(normalizeLineEndings('a\r\nb\rc')).toBe('a\nb\nc');
    expect(
      whitespaceNormalizer.normalizeSlice({
        path: 'x.go',
        source: crlf,
        range: { startLine: 1, endLine: 3 },
      }),
    ).toBe(
      whitespaceNormalizer.normalizeSlice({
        path: 'x.go',
        source: before,
        range: { startLine: 1, endLine: 3 },
      }),
    );
  });

  it('keeps indentation where it changes meaning (Python, YAML)', () => {
    const python = 'if ok:\n    run()\nrun()\n';
    const outdented = 'if ok:\n    run()\n    run()\n';
    const py = (source: string): string =>
      whitespaceNormalizer.normalizeSlice({
        path: 'app/main.py',
        source,
        range: { startLine: 1, endLine: 3 },
      });
    expect(py(python)).toBe('if ok:\n    run()\nrun()');
    expect(py(outdented)).not.toBe(py(python));
    expect(py(python.replace('if ok:', 'if  ok:   '))).toBe(py(python));
  });

  it('keeps the tab of a GNUmakefile recipe', () => {
    const make = (source: string): string =>
      whitespaceNormalizer.normalizeSlice({
        path: 'GNUmakefile',
        source,
        range: { startLine: 2, endLine: 2 },
      });
    expect(make('all:\n\techo hi\n')).toBe('\techo hi');
    expect(make('all:\necho hi\n')).not.toBe(make('all:\n\techo hi\n'));
  });

  it.each([
    ['an inverted range', { startLine: 2, endLine: 1 }],
    ['a start past the end of the file', { startLine: 3, endLine: 3 }],
    ['an end past the end of the file', { startLine: 1, endLine: 3 }],
  ])('rejects %s', (_label, range) => {
    expect(() => whitespaceNormalizer.normalizeSlice({ path: 'x', source: 'a\nb', range })).toThrow(
      RangeError,
    );
  });
});
