// FR-COST-03 and FR-PR-06 on the multi-push fixture: across pushes of one PR, a finding keeps its
// fingerprint when lines shift and loses it when the code is fixed. The fixture is read as files.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { computeFingerprint } from '@kawal/core';
import type { CodeNormalizer, FixtureExpectations } from '@kawal/core';

import { createJsTsNormalizer } from '../src/normalizer.ts';

const SCENARIO = path.resolve(import.meta.dirname, '../../../fixtures/multi-push/sqli-lifecycle');
const FILE = 'src/orders.ts';

let normalizer: CodeNormalizer;
beforeAll(async () => {
  normalizer = await createJsTsNormalizer();
});

const read = (push: string, file: string) => readFileSync(path.join(SCENARIO, push, file), 'utf8');
const expected = (push: string) => JSON.parse(read(push, 'expected.json')) as FixtureExpectations;

/** The normalized sink slice of the SQL query, located through each push's answer key. */
function sqlSink(push: string): string {
  const entry = [...expected(push).vulnerabilities, ...expected(push).safe].find((e) =>
    e.id.startsWith('sqli-orders-status'),
  );
  if (entry === undefined) {
    throw new Error(`${push}: no SQL entry`);
  }
  return normalizer.normalizeSlice({
    path: FILE,
    source: read(push, FILE),
    range: { startLine: entry.location.startLine, endLine: entry.location.endLine },
  });
}

const fingerprint = (sink: string) =>
  computeFingerprint({
    kind: 'taint',
    ruleId: 'js-ts.sql.template-query',
    normalizedSource: 'req . query . status',
    normalizedSink: sink,
    sinkSymbol: 'npm:pg@8.11.3/lib/client.js#Client.query',
  });

describe('FR-COST-03, FR-PR-06: fingerprints across the pushes of one PR', () => {
  it('keeps the SQL injection fingerprint when push 2 shifts it by 5 lines (still open)', () => {
    expect(expected('push-1').vulnerabilities[0]?.location.startLine).toBe(9);
    expect(expected('push-2').vulnerabilities[0]?.location.startLine).toBe(14);
    expect(sqlSink('push-2')).toBe(sqlSink('push-1'));
    expect(fingerprint(sqlSink('push-2'))).toBe(fingerprint(sqlSink('push-1')));
  });

  it('changes it when push 3 fixes the query (resolved)', () => {
    expect(fingerprint(sqlSink('push-3'))).not.toBe(fingerprint(sqlSink('push-2')));
  });
});
