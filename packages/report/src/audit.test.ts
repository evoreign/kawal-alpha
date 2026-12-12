import type { Finding, ScanResult } from '@kawal/core';
import { describe, expect, it } from 'vitest';

import { renderAudit } from './audit.ts';

const finding = (over: Record<string, unknown> = {}): Finding =>
  ({
    id: 'taint-1',
    fingerprint: 'a'.repeat(64),
    kind: 'taint',
    coverageTier: 3,
    title: 'SQL injection',
    location: { file: 'src/pay.ts', startLine: 12, endLine: 12 },
    evidence: [{ analyzer: 'taint', ruleId: 'r', data: { message: 'Input reaches a query.' } }],
    scores: { reachability: 'reachable', exposure: 'unauthenticated', risk: 70, inputs: {} },
    decisions: [],
    tier: 'block',
    status: 'new',
    introducedBy: 'head',
    ...over,
  }) as unknown as Finding;

const result = (findings: Finding[], facts?: ScanResult['facts']): ScanResult =>
  ({
    schemaVersion: 1,
    kawalVersion: '0.0.0',
    config: { source: null, hash: 'c'.repeat(64) },
    advisorySnapshotId: null,
    files: 4,
    adapters: [
      {
        id: 'js-ts',
        version: '1.0.0',
        protocolVersion: '1.0',
        coverageTier: 3,
        files: 4,
        ecosystems: ['npm'],
      },
    ],
    analyzers: [
      { id: 'dependencies', tool: 'osv', status: 'skipped', reason: 'no advisory snapshot' },
      { id: 'taint', tool: 'opengrep', version: '1.0', ruleset: 'abc', status: 'ran' },
    ],
    ...(facts === undefined ? {} : { facts }),
    findings,
  }) as unknown as ScanResult;

describe('FR-RPT-05: the audit report lists everything the scan recorded', () => {
  it('has the scan, adapters, analyzers, facts, gate and every finding', () => {
    const text = renderAudit({
      label: 'PR #1',
      generatedAt: '2026-11-05T01:00:00Z',
      reviewCut: ['repo map'],
      result: result(
        [
          finding(),
          finding({ id: 'ign', fingerprint: 'b'.repeat(64), status: 'ignored', tier: 'info' }),
        ],
        {
          risk: {
            lineRangesKnown: false,
            truncated: false,
            functions: [
              {
                function: 'f',
                name: 'pay',
                file: 'src/pay.ts',
                startLine: 10,
                endLine: 20,
                score: 25,
                signals: [
                  { name: 'route_reachable', points: 10, detail: 'reached from POST /pay' },
                ],
              },
            ],
            areas: [{ path: 'src/pay.ts', score: 25, reasons: [] }],
          },
        },
      ),
    });
    expect(text).toContain('# Kawal audit report: PR #1');
    expect(text).toContain('- dependencies [osv]: skipped: no advisory snapshot');
    expect(text).toContain('- taint [opengrep 1.0] rules abc: ran');
    expect(text).toContain('changed line ranges NOT available');
    expect(text).toContain('  - route_reachable +10: reached from POST /pay');
    expect(text).toContain('BLOCKED: 1 finding at tier block');
    expect(text).toContain('## Findings (2, including ignored)');
    expect(text).toContain('### info · ignored · taint: SQL injection');
    expect(text).toContain('  - message: Input reaches a query.');
    expect(text).toContain('## Left out of the review report\n- repo map');
  });

  it('shows a secret by type and place only, and escapes hostile text', () => {
    const secret = finding({
      kind: 'secret',
      title: 'AWS key </details>',
      evidence: [{ analyzer: 's', ruleId: 'aws', data: { match: 'AKIAIOSFODNN7EXAMPLE' } }],
    });
    const text = renderAudit({ label: 'x', generatedAt: 'now', result: result([secret]) });
    expect(text).not.toContain('AKIA');
    expect(text).not.toContain('</details>');
    expect(text).toContain('src/pay.ts:12-12');
  });

  it('is the same text for the same input', () => {
    const input = { label: 'x', generatedAt: 'now', result: result([finding()]) };
    expect(renderAudit(input)).toBe(renderAudit(input));
    const withCalls = renderAudit({
      ...input,
      aiCalls: [
        {
          headSha: 'abc',
          lane: 'logic',
          model: 'm',
          inputTokens: 1,
          outputTokens: 2,
          costUsd: 0,
          cached: false,
          retried: false,
          outcome: 'ok',
        },
      ],
    });
    expect(withCalls).toContain('## AI model calls'); // FR-AI-08
  });
});
