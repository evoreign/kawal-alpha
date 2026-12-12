import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isKawalError, validateFinding } from '@kawal/core';
import type { Finding } from '@kawal/core';

import { redactSecret, secretFindings } from './findings.ts';

// A platform-absolute folder, like the one gitleaks scans and reports paths under.
const VIEW = path.resolve('/work/view');
/** Low-entropy and clearly fake, so secret scanners on this repository don't flag the test. */
const SECRET = 'kawal-test-example-value-1234';
const OTHER_SECRET = 'kawal-test-other-value-5678';

/** A hit as gitleaks 8.30.1 reports it, for a copy of `file` in the scanned folder. */
const hit = (file: string, line: number, secret = SECRET) => ({
  RuleID: 'generic-api-key',
  Description: 'Detected a Generic API Key, potentially exposing access to various services.',
  File: path.join(VIEW, ...file.split('/')),
  SymlinkFile: '',
  StartLine: line,
  EndLine: line,
  StartColumn: 14,
  EndColumn: 44,
  Match: `JWT_SECRET = '${secret}'`,
  Secret: secret,
  Entropy: 3.8456,
  Fingerprint: `${path.join(VIEW, ...file.split('/'))}:generic-api-key:${String(line)}`,
});

const findingsIn = (
  reports: readonly unknown[],
  files = ['src/config.ts', 'src/other.ts'],
): Finding[] =>
  secretFindings({ reports, viewRoot: VIEW, files: new Set(files), analyzer: 'gitleaks@8.30.1' });
/** Findings from a single gitleaks run. */
const findingsOf = (report: unknown, files?: string[]): Finding[] => findingsIn([report], files);

describe('D1: a leaked secret blocks', () => {
  it('D1: scores 80 at tier block', () => {
    expect(findingsOf([hit('src/config.ts', 7)])[0]).toMatchObject({
      tier: 'block',
      scores: { risk: 80 },
    });
  });
});

describe('FR-SEC-01: gitleaks hits become findings', () => {
  it('reports a hit at its repository path, with type, score and redacted evidence', () => {
    const [finding, ...rest] = findingsOf([hit('src/config.ts', 7)]);
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      kind: 'secret',
      coverageTier: 3,
      title: 'Hard-coded secret (generic-api-key)',
      cwe: ['CWE-798'],
      location: { file: 'src/config.ts', startLine: 7, endLine: 7 },
      tier: 'block',
      status: 'baseline',
      introducedBy: 'base',
      scores: { exposure: 'unknown', risk: 80, inputs: { severitySource: 'cwe:CWE-798' } },
      evidence: [
        {
          analyzer: 'gitleaks@8.30.1',
          ruleId: 'generic-api-key',
          data: { secretType: 'generic-api-key', preview: 'kawa…', length: 29, entropy: 3.85 },
        },
      ],
    });
    expect(finding?.id).toBe(`secret-${finding?.fingerprint.slice(0, 16) ?? ''}`);
    expect(validateFinding(finding).ok).toBe(true);
  });

  it('merges the hits of several gitleaks runs', () => {
    const findings = findingsIn([[hit('src/config.ts', 7)], [], [hit('src/other.ts', 2)]]);
    expect(findings.map((f) => f.location.file).toSorted()).toEqual([
      'src/config.ts',
      'src/other.ts',
    ]);
  });

  it('drops hits outside the files in scope, or outside the scanned folder', () => {
    const outside = { ...hit('src/config.ts', 1), File: path.resolve('/etc/x') };
    const escaping = { ...hit('src/config.ts', 2), File: path.join(VIEW, '..', 'x.ts') };
    const relative = { ...hit('src/config.ts', 3), File: 'src/config.ts' };
    expect(findingsOf([hit('notes/todo.txt', 1), outside, escaping, relative])).toEqual([]);
  });

  it('keeps a finding when the secret moves to another line (line-independent fingerprint)', () => {
    const [before] = findingsOf([hit('src/config.ts', 7)]);
    const [after] = findingsOf([hit('src/config.ts', 30)]);
    expect(after?.fingerprint).toBe(before?.fingerprint);
  });

  it('reports the same secret in one file once, at its first place, with the other places', () => {
    const findings = findingsOf([
      hit('src/config.ts', 9),
      hit('src/config.ts', 3),
      hit('src/config.ts', 9),
      hit('src/config.ts', 5, OTHER_SECRET),
      hit('src/other.ts', 1),
    ]);
    const at = (file: string, line: number) =>
      findings.find((f) => f.location.file === file && f.location.startLine === line)?.evidence[0]
        .data;
    expect(findings).toHaveLength(3);
    expect(at('src/config.ts', 3)).toMatchObject({ otherLocations: ['src/config.ts:9'] });
    expect(at('src/config.ts', 5)).not.toHaveProperty('otherLocations');
    expect(at('src/other.ts', 1)).not.toHaveProperty('otherLocations');
  });

  it('gives the same findings, in fingerprint order, whatever the order of the report', () => {
    const report = [hit('src/other.ts', 1), hit('src/config.ts', 7, OTHER_SECRET)];
    const forward = findingsOf(report);
    expect(findingsOf(report.toReversed())).toEqual(forward);
    expect(forward.map((f) => f.fingerprint)).toEqual(forward.map((f) => f.fingerprint).toSorted());
  });

  it('rejects a report that breaks its schema (SECRETS_OUTPUT_INVALID)', () => {
    const noSecret: Record<string, unknown> = hit('src/config.ts', 7);
    delete noSecret.Secret;
    const invalid = expect.toSatisfy((error: unknown) =>
      isKawalError(error, 'SECRETS_OUTPUT_INVALID'),
    ) as Error;
    for (const report of [{ findings: [] }, [noSecret], [{ ...hit('a', 1), StartLine: 0 }]]) {
      expect(() => findingsOf(report)).toThrow(invalid);
    }
    // One broken run spoils the scan: its hits are unknown.
    expect(() => findingsIn([[hit('src/config.ts', 7)], { findings: [] }])).toThrow(invalid);
  });
});

describe('FR-SEC-02: no secret value in any finding', () => {
  it('never puts the secret, the matched line, or any 5 characters of the secret in a finding', () => {
    const findings = findingsOf([hit('src/config.ts', 7), hit('src/config.ts', 8)]);
    const json = JSON.stringify(findings);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain('JWT_SECRET');
    for (let i = 0; i + 5 <= SECRET.length; i += 1) {
      expect(json).not.toContain(SECRET.slice(i, i + 5));
    }
  });

  it('previews at most the first 4 characters, fewer for short secrets', () => {
    expect(redactSecret('abcdefghijklmnop')).toBe('abcd…');
    expect(redactSecret('abcdefghijklmno')).toBe('ab…');
    expect(redactSecret('abcdefgh')).toBe('ab…');
    expect(redactSecret('abcdefg')).toBe('…');
    // Characters, not UTF-16 code units: a preview never splits one.
    expect(redactSecret('🔑'.repeat(16))).toBe(`${'🔑'.repeat(4)}…`);
  });
});
