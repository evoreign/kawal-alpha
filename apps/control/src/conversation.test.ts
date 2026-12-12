import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Finding, ScanResult } from '@kawal/core';
import { ServiceState } from '@kawal/state';

import { scanHonoringAuthorRule } from './author-ignores.ts';
import { inlineBody, MAX_INLINE, planReport, summaryBody } from './comments.ts';
import { errorOutput, withSharedHead } from './report.ts';
import type { ScanOutcome } from './scan.ts';

const example = JSON.parse(
  readFileSync(
    path.resolve(
      import.meta.dirname,
      '../../../schemas/examples/scan-result/valid-with-finding.json',
    ),
    'utf8',
  ),
) as ScanResult;
const base = example.findings[0]!;

const finding = (n: number, file = 'src/app.ts', line = 10, tier: Finding['tier'] = 'warn') =>
  ({
    ...base,
    fingerprint: n.toString(16).padStart(64, '0'),
    status: 'new',
    tier,
    location: { file, startLine: line, endLine: line },
  }) as Finding;

const diff = new Map<string, [number, number][]>([['src/app.ts', [[8, 14]]]]);

describe('V1: a missing finding is fixed only if its analyzer ran', () => {
  const reported = (body: string) => new Map([[finding(1).fingerprint, { commentId: 9, body }]]);
  const footer = (kind: string) => `<sub>Kawal · ${kind} · ID \`x-1\`</sub>`;
  const ran = (id: string) => ({ id, status: 'ran' as const });

  it('marks it fixed when its analyzer ran and it is not there', () => {
    const plan = planReport({
      findings: [],
      previous: reported(footer('secret')),
      commentable: diff,
      analyzers: [ran('secrets')],
    });
    expect(plan.fixed).toHaveLength(1);
    expect(plan.unchecked).toEqual([]);
  });

  it('keeps it open, unchanged, when its analyzer failed or was skipped', () => {
    for (const status of ['failed', 'skipped'] as const) {
      const plan = planReport({
        findings: [],
        previous: reported(footer('secret')),
        commentable: diff,
        analyzers: [{ id: 'secrets', status, reason: 'why' }],
      });
      expect(plan.fixed).toEqual([]);
      expect(plan.unchecked).toEqual([finding(1).fingerprint]);
    }
  });

  it('only cares about the analyzer of its own kind', () => {
    const plan = planReport({
      findings: [],
      previous: reported(footer('secret')),
      commentable: diff,
      analyzers: [ran('secrets'), { id: 'taint', status: 'failed', reason: 'x' }],
    });
    expect(plan.fixed).toHaveLength(1);
  });

  it('counts a dependency check skipped for lack of a changed manifest as run', () => {
    const plan = planReport({
      findings: [],
      previous: reported(footer('dep_cve')),
      commentable: diff,
      analyzers: [
        { id: 'dependencies', status: 'skipped', reason: 'no manifest or lockfile changed' },
      ],
    });
    expect(plan.fixed).toHaveLength(1);
  });

  it('needs every analyzer for a kind it cannot attribute', () => {
    const plan = planReport({
      findings: [],
      previous: reported(footer('chain')),
      commentable: diff,
      analyzers: [ran('secrets'), { id: 'taint', status: 'failed', reason: 'x' }],
    });
    expect(plan.fixed).toEqual([]);
  });

  it('says in the summary how many findings could not be re-checked', () => {
    const text = summaryBody({
      findings: [],
      blocked: false,
      fixedThisPush: 0,
      headSha: 'a'.repeat(40),
      notInline: [],
      unchecked: 2,
    });
    expect(text).toContain('2 findings reported earlier could not be re-checked');
  });
});

describe('V7: findings over the comment cap are listed by ID, and get a comment later', () => {
  it('lists every finding without an inline comment by its ID in the summary', () => {
    const many = Array.from({ length: MAX_INLINE + 5 }, (_, i) => finding(i + 1));
    const plan = planReport({ findings: many, previous: new Map(), commentable: diff });
    expect(plan.inline).toHaveLength(MAX_INLINE);
    expect(plan.summaryOnly).toHaveLength(5);
    const text = summaryBody({
      findings: many,
      blocked: false,
      fixedThisPush: 0,
      headSha: 'a'.repeat(40),
      notInline: plan.summaryOnly,
    });
    expect(text).toContain('By ID:');
    for (const f of plan.summaryOnly) {
      expect(text).toContain(`\`${f.id.replaceAll('-', '\\-')}\``);
    }
  });

  it('gives an open finding that has no comment one on a later push, if there is room', () => {
    const f = finding(1);
    const plan = planReport({
      findings: [f],
      previous: new Map([[f.fingerprint, { body: 'listed only' }]]),
      commentable: diff,
    });
    expect(plan.inline.map((e) => e.fingerprint)).toEqual([f.fingerprint]);
    expect(plan.stillOpen).toEqual([]);
  });

  it('does not, when the push is already at the cap, or the file is not in the diff', () => {
    // Sorted after the others (a larger fingerprint), so the cap is reached before it.
    const f = finding(9999);
    const previous = new Map([[f.fingerprint, { body: 'listed only' }]]);
    const full = Array.from({ length: MAX_INLINE }, (_, i) => finding(i + 100));
    const capped = planReport({ findings: [...full, f], previous, commentable: diff });
    expect(capped.stillOpen).toEqual([f.fingerprint]);
    const away = planReport({
      findings: [finding(9999, 'src/other.ts')],
      previous,
      commentable: diff,
    });
    expect(away.stillOpen).toEqual([f.fingerprint]);
  });
});

describe('B15: the summary stays under 65,000 characters', () => {
  const baseInput = {
    findings: [finding(1)],
    blocked: false,
    fixedThisPush: 0,
    headSha: 'a'.repeat(40),
    notInline: [],
  };

  it('cuts the copy-paste report first, with a note, and leaves nothing open', () => {
    const review = Array.from(
      { length: 5000 },
      (_, i) => `line ${String(i)} ${'x'.repeat(40)}`,
    ).join('\n');
    const text = summaryBody({ ...baseInput, review });
    expect(text.length).toBeLessThan(65_000);
    expect(text).toContain('the report was cut to fit');
    expect(text.match(/<details>/g)?.length).toBe(text.match(/<\/details>/g)?.length);
    expect(text.match(/^```/gm)?.length).toBe(2);
    expect(text).toContain('- [ ] ');
  });

  it('keeps a short report whole', () => {
    const text = summaryBody({ ...baseInput, review: 'short report' });
    expect(text).toContain('short report');
    expect(text).not.toContain('was cut');
  });

  it('escapes error reasons in the check summary', () => {
    const out = errorOutput('failure', 'SCAN_FAILED: <img src=x onerror=1> [link](http://x)');
    // Every markdown and html character carries a backslash, so none of it renders.
    expect(out.summary).toContain(String.raw`\<img`);
    expect(out.summary).toContain(String.raw`\[link\]`);
  });
});

describe('unignore wording', () => {
  it('tells how to undo with the command', () => {
    const body = inlineBody(finding(1));
    expect(body).toContain('/kawal unignore');
    expect(body).not.toContain('Unresolve this conversation to undo');
  });
});

describe('V5: one verdict per commit', () => {
  const output = { conclusion: 'success' as const, title: '✅ No new findings', summary: 'ok' };

  it('leaves a lone pull request alone', () => {
    expect(withSharedHead(output, [])).toEqual(output);
  });

  it('takes the stricter conclusion when another pull request with the same head blocks', () => {
    const out = withSharedHead(output, [{ pullNumber: 13, blocked: true }]);
    expect(out.conclusion).toBe('failure');
    expect(out.title).toContain('#13');
    expect(out.summary).toContain('also open in #13');
  });

  it('only mentions the other pull request when it does not block', () => {
    const out = withSharedHead(output, [{ pullNumber: 13, blocked: false }]);
    expect(out.conclusion).toBe('success');
    expect(out.summary).toContain('#13');
  });
});

describe('B7: the author cannot clear their own blocker', () => {
  const outcome = (findings: Finding[]): ScanOutcome => ({
    result: { ...example, findings },
    blocked: findings.some((f) => f.tier === 'block'),
    notes: [],
  });
  const blocking = finding(1, 'src/app.ts', 10, 'block');
  const warning = finding(2, 'src/app.ts', 12, 'warn');

  async function withState<T>(run: (state: ServiceState) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(tmpdir(), 'kawal-b7-'));
    const state = new ServiceState(path.join(dir, 'kawal.db'), () => 1);
    try {
      return await run(state);
    } finally {
      state.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** A scan that blocks exactly when the blocking finding is not ignored. */
  const scanner = (calls: (readonly string[])[]) => (ignored: readonly string[]) => {
    calls.push(ignored);
    return Promise.resolve(
      outcome(
        [blocking, warning].map((f) =>
          ignored.includes(f.fingerprint) ? { ...f, status: 'ignored', tier: 'info' } : f,
        ),
      ),
    );
  };

  it("does not apply the author's own ignore to a finding that is now blocking", async () => {
    await withState(async (state) => {
      // Ignored while it was a warning, by the author of the pull request being scanned.
      state.ignore(7, blocking.fingerprint, {
        author: 'author1',
        reason: 'test data',
        pullNumber: 12,
        tier: 'warn',
      });
      const calls: (readonly string[])[] = [];
      const result = await scanHonoringAuthorRule({
        state,
        repositoryId: 7,
        contributors: new Set(['author1']),
        scan: scanner(calls),
      });
      expect(result.blocked).toBe(true);
      expect(calls).toEqual([[]]);
    });
  });

  it("still applies the author's ignore to a finding that is not blocking, with a second scan", async () => {
    await withState(async (state) => {
      state.ignore(7, warning.fingerprint, {
        author: 'author1',
        reason: 'test data',
        pullNumber: 12,
        tier: 'warn',
      });
      const calls: (readonly string[])[] = [];
      const result = await scanHonoringAuthorRule({
        state,
        repositoryId: 7,
        contributors: new Set(['author1']),
        scan: scanner(calls),
      });
      expect(calls).toEqual([[], [warning.fingerprint]]);
      expect(
        result.result.findings.find((f) => f.fingerprint === warning.fingerprint)?.status,
      ).toBe('ignored');
    });
  });

  it("FR-PR-10: a pusher's or commit author's earlier ignore does not clear the blocker either", async () => {
    await withState(async (state) => {
      state.ignore(7, blocking.fingerprint, {
        author: 'Pusher',
        reason: 'test data',
        pullNumber: 3,
        tier: 'warn',
      });
      const calls: (readonly string[])[] = [];
      const result = await scanHonoringAuthorRule({
        state,
        repositoryId: 7,
        contributors: new Set(['author1', 'pusher']),
        scan: scanner(calls),
      });
      expect(result.blocked).toBe(true);
      expect(calls).toEqual([[]]);
    });
  });

  it("applies someone else's ignore as before, in one scan", async () => {
    await withState(async (state) => {
      state.ignore(7, blocking.fingerprint, {
        author: 'maya',
        reason: 'test data',
        pullNumber: 12,
        tier: 'block',
      });
      const calls: (readonly string[])[] = [];
      const result = await scanHonoringAuthorRule({
        state,
        repositoryId: 7,
        contributors: new Set(['author1']),
        scan: scanner(calls),
      });
      expect(calls).toEqual([[blocking.fingerprint]]);
      expect(result.blocked).toBe(false);
    });
  });
});
