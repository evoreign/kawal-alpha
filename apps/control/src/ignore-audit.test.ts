import { describe, expect, it } from 'vitest';

import type { IgnoreRecord } from '@kawal/state';

import { ignoreAuditBody, parseCommand } from './commands.ts';

describe('FR-PR-10: the ignore audit export', () => {
  const record = (n: number, extra: Partial<IgnoreRecord> = {}): IgnoreRecord => ({
    fingerprint: n.toString(16).padStart(64, '0'),
    author: 'alice',
    reason: 'only used in tests',
    pullNumber: n,
    createdAt: Date.UTC(2026, 10, 3),
    ...extra,
  });
  const rowsOf = (body: string) => body.split('\n').filter((line) => line.startsWith('| `'));

  it('is the /kawal ignores command', () => {
    expect(parseCommand('/kawal ignores')).toEqual({ name: 'ignores' });
  });

  it('says so when nothing was ever ignored', () => {
    expect(ignoreAuditBody([])).toBe('nothing has been ignored in this repository.');
  });

  it('lists who, why, where, when, and whether it was undone, newest first', () => {
    const body = ignoreAuditBody([
      record(1),
      record(2, { revokedBy: 'bob', revokedAt: Date.UTC(2026, 10, 4) }),
    ]);
    expect(body).toContain('2 (1 active, 1 undone)');
    const rows = rowsOf(body);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('#2');
    expect(rows[0]).toContain('undone by @bob on 2026-11-04');
    expect(rows[1]).toContain('@alice');
    expect(rows[1]).toContain('only used in tests');
    expect(rows[1]).toContain('2026-11-03');
    expect(rows[1]).toContain('| active |');
  });

  it('escapes the reason so it cannot add links or break the table', () => {
    const body = ignoreAuditBody([record(1, { reason: '[x](https://evil.example) | <b>hi</b>' })]);
    const [row] = rowsOf(body);
    expect(row).not.toMatch(/(?<!\\)\]\(/);
    expect(row).not.toMatch(/(?<!\\)<b>/);
    // Six cells: the unescaped pipes are the two ends and the five between cells.
    expect(row?.split(/(?<!\\)\|/)).toHaveLength(8);
  });

  it('lists the newest 30 and counts the rest', () => {
    const body = ignoreAuditBody(Array.from({ length: 35 }, (_, i) => record(i + 1)));
    expect(rowsOf(body)).toHaveLength(30);
    expect(body).toContain('5 older not listed');
    expect(rowsOf(body)[0]).toContain('#35');
  });
});
