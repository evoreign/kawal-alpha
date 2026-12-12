import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { ScanResult } from '@kawal/core';

import { checkOutput, withSharedHead } from './report.ts';

const example = JSON.parse(
  readFileSync(
    path.resolve(
      import.meta.dirname,
      '../../../schemas/examples/scan-result/valid-with-finding.json',
    ),
    'utf8',
  ),
) as ScanResult;
const [finding] = example.findings;

describe('FR-APP-03: the check summary', () => {
  it('passes the check when nothing blocks, and names the new findings', () => {
    const output = checkOutput({
      result: {
        ...example,
        findings: finding === undefined ? [] : [{ ...finding, tier: 'warn', status: 'new' }],
      },
      blocked: false,
      notes: [],
    });
    expect([output.conclusion, output.title]).toEqual([
      'success',
      '✅ 1 new finding, none blocking',
    ]);
  });

  it('D3: a baseline block finding is listed as existing and is not called blocking', () => {
    const output = checkOutput({
      result: {
        ...example,
        delta: { mergeBase: 'a'.repeat(40) },
        findings: finding === undefined ? [] : [{ ...finding, tier: 'block', status: 'baseline' }],
      },
      blocked: false,
      notes: [],
    });
    expect([output.conclusion, output.title]).toEqual(['success', '✅ No new findings']);
    expect(output.summary).toContain('| block | existing |');
    expect(output.summary).not.toContain('CAUTION');
  });

  it('D3: a new block finding fails the check and is counted as blocking', () => {
    const output = checkOutput({
      result: {
        ...example,
        delta: { mergeBase: 'a'.repeat(40) },
        findings:
          finding === undefined
            ? []
            : [
                { ...finding, tier: 'block', status: 'new' },
                { ...finding, fingerprint: 'b'.repeat(64), tier: 'block', status: 'baseline' },
              ],
      },
      blocked: true,
      notes: [],
    });
    expect(output.title).toBe('❌ 1 blocking finding');
  });

  it('FR-RPT-04: starts with the status line', () => {
    const output = checkOutput({ result: example, blocked: false, notes: [] });
    expect(output.summary.split('\n')[0]).toBe(
      '✅ Static analysis complete (AI review is off for this repository).',
    );
  });

  it('FR-RPT-04: says the AI review is its own check when the lane is on for the repository', () => {
    const output = checkOutput(
      { result: example, blocked: false, notes: [] },
      { state: 'ai_separate' },
    );
    expect(output.summary.split('\n')[0]).toContain('AI review runs as its own check');
    expect(output.summary).not.toContain('AI review is off');
  });

  it('keeps repository and advisory text from adding links, images, or HTML', () => {
    if (finding === undefined) {
      throw new Error('the example has a finding');
    }
    const output = checkOutput({
      result: {
        ...example,
        findings: [
          {
            ...finding,
            title: 'pkg 1.0: <img src=x> [click](https://evil.example)',
            location: { ...finding.location, file: '![](https://tracker.example/p.png)' },
          },
        ],
      },
      blocked: true,
      notes: ['skipped ![x](https://tracker.example/q.png) (symbolic link or unsupported name)'],
    });
    // No unescaped image, link, or tag syntax is left.
    expect(output.summary).not.toMatch(/(?<!\\)!(?=\\?\[)|(?<!\\)\]\(|(?<!\\)</);
    expect(output.summary).toContain('\\<img src=x\\>');
    expect(output.summary).toContain('\\!\\[\\]\\(https://tracker\\.example/p\\.png\\)');
  });

  it('FR-RPT-04: a blocking check opens with a red callout; a clean one says nothing was found', () => {
    const blocked = checkOutput({
      result: {
        ...example,
        findings: example.findings.map((f) => ({ ...f, tier: 'block', status: 'new' })),
      },
      blocked: true,
      notes: [],
    });
    expect(blocked.title.startsWith('❌ ')).toBe(true);
    expect(blocked.summary).toContain('> [!CAUTION]');
    expect(blocked.annotations.every((a) => a.title.startsWith('🛡️ static · '))).toBe(true);
    const clean = checkOutput({ result: { ...example, findings: [] }, blocked: false, notes: [] });
    expect(clean.title).toBe('✅ No new findings');
    expect(clean.summary).toContain('✅ Nothing found in');
    expect(clean.summary).not.toContain('block ·');
    expect(clean.summary).not.toContain('[!CAUTION]');
  });
});

describe('FR-APP-03: an incomplete scan follows KAWAL_ON_ERROR', () => {
  const withAnalyzers = (analyzers: ScanResult['analyzers'], blocked = false) => ({
    result: { ...example, findings: [], ...(analyzers === undefined ? {} : { analyzers }) },
    blocked,
    notes: [],
  });
  const failedSecrets = [
    { id: 'dependencies', status: 'ran' as const },
    { id: 'secrets', status: 'failed' as const, reason: 'gitleaks <b>crashed</b>' },
  ];

  it('completes neutral by default, says which check failed, and never shows a tick', () => {
    const output = checkOutput(withAnalyzers(failedSecrets));
    expect(output.conclusion).toBe('neutral');
    expect(output.title).toBe('⚠️ Scan incomplete: secrets check failed');
    expect(output.title).not.toContain('✅');
    expect(output.summary).toContain('Scan incomplete');
    expect(output.summary).toContain('Re-run the check');
    expect(output.summary).not.toContain('<b>');
  });

  it('follows onError: failure', () => {
    const output = checkOutput(withAnalyzers(failedSecrets), { state: 'ai_off' }, 'failure');
    expect([output.conclusion, output.title]).toEqual([
      'failure',
      '⚠️ Scan incomplete: secrets check failed',
    ]);
  });

  it('stays failure with the blocking title when a finding blocks', () => {
    const output = checkOutput({
      ...withAnalyzers(failedSecrets, true),
      result: {
        ...example,
        analyzers: failedSecrets,
        findings: finding === undefined ? [] : [{ ...finding, tier: 'block', status: 'new' }],
      },
    });
    expect(output.conclusion).toBe('failure');
    expect(output.title).toMatch(/^❌ /);
  });

  describe('a source file too large to analyze', () => {
    const tooLarge = (paths: string[], count = paths.length, blocked = false) => ({
      ...withAnalyzers([{ id: 'taint', status: 'ran' as const }], blocked),
      result: {
        ...example,
        findings: [],
        analyzers: [{ id: 'taint', status: 'ran' as const }],
        notAnalyzed: {
          counts: { 'too-large': count },
          files: paths.map((path) => ({ path, reason: 'too-large' as const })),
        },
      },
    });

    it('makes the scan incomplete, never a tick, and names the file', () => {
      const output = checkOutput(tooLarge(['src/big.js']));
      expect(output.conclusion).toBe('neutral');
      expect(output.title).toBe('⚠️ Scan incomplete: 1 source file too large to analyze');
      expect(output.summary).toContain('[!WARNING]');
      expect(output.summary).toContain(
        'Scan incomplete: 1 source file is over 1,000,000 bytes and was not analyzed (src/big\\.js)',
      );
      expect(output.summary).not.toContain('Re-run');
    });

    it('follows onError', () => {
      expect(checkOutput(tooLarge(['a.js']), { state: 'ai_off' }, 'failure').conclusion).toBe(
        'failure',
      );
    });

    it('names at most 5 files, escaped, then counts the rest', () => {
      const hostile = '[x](https://evil.example)<b>.js';
      const files = [hostile, 'b.js', 'c.js', 'd.js', 'e.js', 'f.js'];
      const output = checkOutput(tooLarge(files, 8));
      expect(output.title).toBe('⚠️ Scan incomplete: 8 source files too large to analyze');
      expect(output.summary).toContain('\\[x\\]\\(https://evil\\.example\\)\\<b\\>\\.js');
      expect(output.summary).not.toContain('<b>');
      expect(output.summary).toContain('e\\.js and 3 more)');
      expect(output.summary).not.toContain('f\\.js');
    });

    it('says both when a check also failed', () => {
      const both = {
        ...tooLarge(['a.js']),
        result: { ...tooLarge(['a.js']).result, analyzers: failedSecrets },
      };
      const output = checkOutput(both);
      expect(output.title).toBe(
        '⚠️ Scan incomplete: secrets check failed, 1 source file too large to analyze',
      );
      expect(output.summary).toContain('checks failed: **secrets**');
      expect(output.summary).toContain('Also, 1 source file is over 1,000,000 bytes');
    });

    it('stays blocked and red, and mentions the file under the same callout', () => {
      const blocked = {
        ...tooLarge(['a.js'], 1, true),
        result: {
          ...tooLarge(['a.js']).result,
          findings:
            finding === undefined
              ? []
              : [{ ...finding, tier: 'block' as const, status: 'new' as const }],
        },
      };
      const output = checkOutput(blocked);
      expect(output.conclusion).toBe('failure');
      expect(output.title).toMatch(/^❌ /);
      expect(output.summary).toContain('Also, 1 source file is over 1,000,000 bytes');
    });
  });

  it('is unchanged success when every analyzer ran, or some were only skipped', () => {
    for (const analyzers of [
      [{ id: 'secrets', status: 'ran' as const }],
      [{ id: 'secrets', status: 'skipped' as const, reason: 'no tool' }],
      undefined,
    ]) {
      const output = checkOutput(withAnalyzers(analyzers), { state: 'ai_off' }, 'failure');
      expect([output.conclusion, output.title]).toEqual(['success', '✅ No new findings']);
    }
  });

  it('withSharedHead keeps an incomplete verdict and lets a blocked sibling win', () => {
    const output = checkOutput(withAnalyzers(failedSecrets));
    expect(withSharedHead(output, [{ pullNumber: 2, blocked: false }]).conclusion).toBe('neutral');
    expect(withSharedHead(output, [{ pullNumber: 2, blocked: true }]).conclusion).toBe('failure');
  });
});
