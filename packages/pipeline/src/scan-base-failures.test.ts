import { describe, expect, it } from 'vitest';

import { computeFingerprint, validateScanResult } from '@kawal/core';
import type { Finding } from '@kawal/core';

import { runScan } from './scan.ts';
import type { ScanAnalyzer } from './scan.ts';

const secret = (file: string): Finding => {
  const fingerprint = computeFingerprint({
    kind: 'secret',
    secretType: 'test',
    file,
    secretValueHash: 'c'.repeat(64),
  });
  return {
    id: `secret-${fingerprint.slice(0, 16)}`,
    fingerprint,
    kind: 'secret',
    coverageTier: 3,
    title: 'Hard-coded secret (test)',
    cwe: ['CWE-798'],
    location: { file, startLine: 1, endLine: 1 },
    evidence: [{ analyzer: 'test@1.0.0', ruleId: 'test', data: {} }],
    scores: { exposure: 'unknown', risk: 75, inputs: {} },
    decisions: [],
    tier: 'warn',
    status: 'baseline',
    introducedBy: 'base',
  };
};

const scan = (analyzers: readonly ScanAnalyzer[], baselineUnknown?: readonly string[]) =>
  runScan({
    files: ['src/a.ts'],
    config: { version: 1 },
    configSource: null,
    adapters: [],
    kawalVersion: '0.0.0',
    analyzers,
    delta: {
      mergeBase: 'a'.repeat(40),
      baseline: [],
      ...(baselineUnknown === undefined ? {} : { baselineUnknown }),
    },
  });

describe('B11: a base run that failed does not make old findings look new', () => {
  const found: ScanAnalyzer = {
    id: 'secrets',
    run: () => Promise.resolve({ findings: [secret('src/a.ts')] }),
  };

  it('marks a finding new when the base run was fine and did not have it', async () => {
    const result = await scan([found], []);
    expect(result.findings.map((f) => f.status)).toEqual(['new']);
  });

  it('marks the findings of an analyzer that failed on the base side baseline', async () => {
    const result = await scan([found], ['secrets']);
    expect(validateScanResult(result).ok).toBe(true);
    expect(result.findings.map((f) => [f.status, f.introducedBy])).toEqual([['baseline', 'base']]);
  });

  it('leaves the findings of other analyzers alone', async () => {
    const result = await scan([found], ['taint']);
    expect(result.findings.map((f) => f.status)).toEqual(['new']);
  });
});

describe('V1: an analyzer that finished only part of its work is recorded as failed', () => {
  it('keeps its findings and says why, so a missing finding is not taken for fixed', async () => {
    const result = await scan([
      {
        id: 'taint',
        run: () =>
          Promise.resolve({
            findings: [secret('src/a.ts')],
            incomplete: 'the cross-file analysis failed: boom',
          }),
      },
    ]);
    expect(result.findings).toHaveLength(1);
    expect(result.analyzers?.find((a) => a.id === 'taint')).toEqual({
      id: 'taint',
      status: 'failed',
      reason: 'the cross-file analysis failed: boom',
    });
  });
});
