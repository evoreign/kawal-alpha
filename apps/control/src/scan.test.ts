import { describe, expect, it } from 'vitest';

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { buildReviewInput } from '@kawal/review-input';

import { errorSummary, isDependencyFile, parseScanOutput, reasonToSkipTools } from './scan.ts';

describe("what a failed scan's check says", () => {
  it("keeps a crash's error lines, not the stack trace's last lines", () => {
    const crash = [
      'scanning 3 changed files since abc (merge base with main).',
      'node:events:497',
      'throw er; // Unhandled error event',
      'Error: write EPIPE',
      'at afterWriteDispatched (node:internal/stream_base_commons:159:15)',
      "errno: -32, code: 'EPIPE', syscall: 'write'",
      '}',
      'Node.js v24.22.0',
    ];
    expect(errorSummary(crash)).toBe(
      "Error: write EPIPE errno: -32, code: 'EPIPE', syscall: 'write'",
    );
  });

  it("keeps Kawal's own error codes", () => {
    expect(errorSummary(['scanning 2 files', 'DELTA_BASE_UNKNOWN: Cannot compare with "x".'])).toBe(
      'DELTA_BASE_UNKNOWN: Cannot compare with "x".',
    );
  });

  it('falls back to the last three lines', () => {
    expect(errorSummary(['a', 'b', 'c', 'd'])).toBe('b c d');
  });
});

describe('ADR-013: which changes need the sandbox tools', () => {
  it.each([
    ['package.json', true],
    ['web/package-lock.json', true],
    ['requirements-dev.txt', true],
    ['services/api/go.mod', true],
    ['pnpm-lock.yaml', true],
    ['src/app.ts', false],
    ['README.md', false],
    ['pyproject.toml', false],
    ['package.json.bak', false],
  ])('%s is a dependency file: %s', (file, expected) => {
    expect(isDependencyFile(file)).toBe(expected);
  });

  it('skips the tools only for nothing in scope, or only dependency files', () => {
    expect(reasonToSkipTools([])).toContain('nothing for them to check');
    expect(reasonToSkipTools(['package.json', 'package-lock.json'])).toContain(
      'only dependency files changed',
    );
    expect(reasonToSkipTools(['package.json', 'src/app.ts'])).toBeUndefined();
    // Text can hold a secret, so it is scanned unless the team excludes it.
    expect(reasonToSkipTools(['docs/guide.md'])).toBeUndefined();
  });
});

describe('FR-AI-04: the scan output carries the model input only when it is valid', () => {
  const result = readFileSync(
    path.resolve(
      import.meta.dirname,
      '../../../schemas/examples/scan-result/valid-with-finding.json',
    ),
    'utf8',
  );
  const input = buildReviewInput({
    diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y',
    files: [{ path: 'a.ts', content: 'y\n' }],
  });

  it('returns it next to the result when it passes validation', () => {
    const outcome = parseScanOutput(0, result, '', JSON.stringify(input));
    expect(outcome.reviewInput).toEqual(input);
    expect(outcome.result.findings.length).toBeGreaterThan(0);
  });

  it('returns the result alone when there is no input, or it is not valid', () => {
    for (const text of [undefined, '', 'not json', '[]', '{"chunks":[],"notReviewed":"x"}']) {
      const outcome = parseScanOutput(0, result, '', text);
      expect(outcome.reviewInput).toBeUndefined();
      expect(outcome.result.findings.length).toBeGreaterThan(0);
    }
  });

  it('still fails the scan for a broken result, whatever the input', () => {
    expect(() => parseScanOutput(0, 'not a result', '', JSON.stringify(input))).toThrow();
  });
});

describe("NFR-09: the CLI's timings line goes to the log, not the notes", () => {
  const result = readFileSync(
    path.resolve(
      import.meta.dirname,
      '../../../schemas/examples/scan-result/valid-with-finding.json',
    ),
    'utf8',
  );

  it('keeps the step durations apart from the notes', () => {
    const outcome = parseScanOutput(
      0,
      result,
      'kawal: gate passed: 0 block.\nkawal: timings {"structure":120,"base.secrets":4}\n',
    );
    expect(outcome.notes).toEqual(['gate passed: 0 block.']);
    expect(outcome.timings).toEqual({ stage: { structure: 120, 'base.secrets': 4 } });
  });

  it.each([
    'kawal: timings {"x":"<script>"}',
    'kawal: timings {"a b":1}',
    'kawal: timings {"x":-1}',
    'kawal: timings {broken',
  ])('drops a line that is not names and whole numbers: %s', (line) => {
    const outcome = parseScanOutput(0, result, line);
    expect(outcome.timings).toBeUndefined();
    expect(outcome.notes).toEqual([]);
  });
});
