import { describe, expect, it } from 'vitest';

import { buildReviewInput } from './build.ts';
import {
  changedFunctions,
  changedIdentifiers,
  CONTEXT_LIMITS,
  contextBlocks,
  cutCode,
  findRemovedChecks,
  isDocPath,
  planCode,
  selectDocs,
  symbolsOf,
} from './context.ts';
import type { FunctionRef, ReviewContext } from './context.ts';
import { parseReviewInput } from './validate.ts';

const diffOf = (file: string, body: string): string =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${body}\n`;

describe('FR-AI-15: checks this change removed', () => {
  it('lists a removed clamp, throw and access check with no counterpart added', () => {
    const diff = diffOf(
      'src/coupon.ts',
      [
        '@@ -10,7 +10,4 @@ export function apply() {',
        ' const x = 1;',
        '-  if (!user.isAdmin) throw new ForbiddenError();',
        '-  const off = Math.min(discount, cap);',
        '+  const off = discount;',
        ' return off;',
      ].join('\n'),
    );
    const found = findRemovedChecks(diff);
    expect(found.map((c) => [c.line, c.kind])).toEqual([
      [11, 'throw'],
      [12, 'clamp'],
    ]);
  });

  it('skips a check that was only changed, moved, or is in a comment or a test', () => {
    const changed = diffOf(
      'src/a.ts',
      [
        '@@ -1,3 +1,3 @@',
        '-  if (amount > limit) fail(amount);',
        '+  if (amount >= limit) fail(amount);',
      ].join('\n'),
    );
    expect(findRemovedChecks(changed)).toEqual([]);
    const moved = diffOf(
      'src/a.ts',
      [
        '@@ -1,3 +1,3 @@',
        '-  assertOwner(user, row);',
        ' ok();',
        '+  assertOwner(user, row);',
      ].join('\n'),
    );
    expect(findRemovedChecks(moved)).toEqual([]);
    const comment = diffOf(
      'src/a.ts',
      ['@@ -1,2 +1,1 @@', '-  // if (x) throw new Error()', ' ok();'].join('\n'),
    );
    expect(findRemovedChecks(comment)).toEqual([]);
    const test = diffOf(
      'src/a.test.ts',
      ['@@ -1,2 +1,1 @@', '-  if (x) throw new Error()', ' ok();'].join('\n'),
    );
    expect(findRemovedChecks(test)).toEqual([]);
  });

  it('leaves out a deleted file and sorts by file and line', () => {
    const deleted =
      'diff --git a/old.ts b/old.ts\ndeleted file mode 100644\n--- a/old.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-if (x) throw new Error();\n-ok();\n';
    expect(findRemovedChecks(deleted)).toEqual([]);
    const two =
      diffOf('b.ts', '@@ -5,2 +5,1 @@\n-  if (a > b) return;\n ok();') +
      diffOf('a.ts', '@@ -9,2 +9,1 @@\n-  require(auth);\n ok();');
    expect(findRemovedChecks(two).map((c) => c.file)).toEqual(['a.ts', 'b.ts']);
  });

  it('is deterministic', () => {
    const diff = diffOf(
      'a.ts',
      '@@ -1,3 +1,1 @@\n-  if (x) throw new Error();\n-  Math.max(a, b);\n ok();',
    );
    expect(findRemovedChecks(diff)).toEqual(findRemovedChecks(diff));
  });
});

describe('FR-AI-15: documentation that names what the change touched', () => {
  const symbols = symbolsOf(
    ['EscrowService.releaseDue'],
    ['ESCROW_HOLD_DAYS'],
    ['src/escrow/release.ts'],
  );

  it('recognises documentation paths', () => {
    expect(isDocPath('docs/architecture.md')).toBe(true);
    expect(isDocPath('README.md')).toBe(true);
    expect(isDocPath('packages/a/README.md')).toBe(true);
    expect(isDocPath('AGENTS.md')).toBe(true);
    expect(isDocPath('docs/adr/ADR-001-x.md')).toBe(true);
    expect(isDocPath('src/notes.md')).toBe(false);
    expect(isDocPath('docs/image.png')).toBe(false);
    expect(isDocPath('docs/fixtures/a.md')).toBe(false);
  });

  it('keeps only the paragraphs that name a changed symbol, with their lines', () => {
    const text = [
      '# Payouts',
      '',
      'Nightly the jobs process runs payout-run.',
      '',
      '`EscrowService.releaseDue` releases every held escrow row.',
      'A refund after release is debited from the ledger.',
      '',
      'Admins can cancel a payout that is pending.',
    ].join('\n');
    const docs = selectDocs([{ file: 'docs/payouts.md', text }], symbols);
    expect(docs).toEqual([
      {
        file: 'docs/payouts.md',
        startLine: 5,
        endLine: 6,
        text: '`EscrowService.releaseDue` releases every held escrow row.\nA refund after release is debited from the ledger.',
      },
    ]);
  });

  it('needs two points: one common word alone is not enough', () => {
    const docs = selectDocs([{ file: 'docs/misc.md', text: 'The escrow is boring.' }], symbols);
    expect(docs).toEqual([]);
  });

  it('is capped at the docs limit and sorted by file and line', () => {
    const paragraph = `releaseDue holds rows. ${'x'.repeat(1000)}`;
    const text = Array.from({ length: 20 }, () => paragraph).join('\n\n');
    const docs = selectDocs(
      [
        { file: 'docs/b.md', text },
        { file: 'docs/a.md', text },
      ],
      symbols,
    );
    const size = docs.reduce((n, d) => n + d.text.length, 0);
    expect(size).toBeLessThanOrEqual(CONTEXT_LIMITS.docs);
    expect(docs.length).toBeGreaterThan(1);
    expect(docs.map((d) => d.file)).toEqual(docs.map((d) => d.file).toSorted());
  });

  it('finds identifiers on added lines only', () => {
    const diff = diffOf(
      'a.ts',
      '@@ -1,2 +1,3 @@\n-const oldName_here = 1;\n+const newCamelName = PAYOUT_MINIMUM_CENTS;\n+// commentedIdentifier is ignored\n ok',
    );
    expect(changedIdentifiers(diff)).toEqual(['PAYOUT_MINIMUM_CENTS', 'newCamelName']);
  });
});

describe('FR-AI-15: callers and callees from the call graph', () => {
  const fn = (
    id: string,
    file: string,
    name: string,
    startLine: number,
    endLine: number,
  ): FunctionRef => ({ id, file, name, startLine, endLine });
  const functions = [
    fn('a', 'src/changed.ts', 'applyCoupon', 1, 10),
    fn('b', 'src/route.ts', 'handler', 1, 5),
    fn('c', 'src/money.ts', 'percentOf', 2, 4),
    fn('d', 'src/plain.ts', 'noRule', 1, 3),
    fn('e', 'src/route.test.ts', 'testIt', 1, 3),
    fn('f', 'src/changed.ts', 'untouched', 20, 30),
  ];
  const calls = [
    { from: 'b', to: 'a' },
    { from: 'e', to: 'a' },
    { from: 'a', to: 'c' },
    { from: 'a', to: 'd' },
    { from: 'f', to: 'c' },
  ];
  const changedFiles = new Set(['src/changed.ts']);
  const changed = changedFunctions(functions, { 'src/changed.ts': [[2, 3]] }, changedFiles);

  it('takes only the functions the change touched', () => {
    expect(changed.map((f) => f.name)).toEqual(['applyCoupon']);
  });

  it('plans unchanged callers first, then callees, and leaves out tests and changed files', () => {
    const plan = planCode(functions, calls, changed, changedFiles);
    expect(plan.map((c) => [c.role, c.fn.name])).toEqual([
      ['caller', 'handler'],
      ['callee', 'percentOf'],
      ['callee', 'noRule'],
    ]);
    expect(plan[0]?.reason).toContain('applyCoupon');
  });

  it('cuts the text, keeps a callee only if it holds a rule, and trims a long function', () => {
    const plan = planCode(functions, calls, changed, changedFiles);
    const texts = new Map([
      ['src/route.ts', Array.from({ length: 5 }, (_, i) => `line ${String(i + 1)}`).join('\n')],
      [
        'src/money.ts',
        [
          '/** Basis points: 100 bps = 1%. */',
          'export function percentOf(a, bps) {',
          '  return a * bps;',
          '}',
        ].join('\n'),
      ],
      ['src/plain.ts', 'function noRule() {\n  return 1;\n}'],
    ]);
    const code = cutCode(plan, texts);
    // A callee with a comment above it is a rule; one with neither a comment nor a check is not.
    expect(code.map((c) => c.name)).toEqual(['handler', 'percentOf']);
    expect(code[1]?.startLine).toBe(1);
    const long = cutCode(
      [{ fn: fn('z', 'src/long.ts', 'big', 1, 200), role: 'caller', reason: 'calls x' }],
      new Map([['src/long.ts', Array.from({ length: 200 }, () => 'x').join('\n')]]),
    );
    expect(long[0]?.endLine).toBe(CONTEXT_LIMITS.functionLines);
    expect(long[0]?.text).toContain('...');
  });
});

describe('FR-AI-15: the rendered blocks are bounded', () => {
  it('stays under the total limit and leaves out empty blocks', () => {
    const context: ReviewContext = {
      docs: [{ file: 'docs/a.md', startLine: 1, endLine: 1, text: 'releaseDue rule' }],
      code: [],
      scannedFiles: 1,
    };
    const diff = diffOf('a.ts', '@@ -1,2 +1,1 @@\n-  if (x) throw new Error();\n ok();');
    const blocks = contextBlocks(['removed', 'docs', 'callers'], diff, context);
    expect(blocks.map((b) => b.tag)).toEqual(['removed_checks', 'repo_docs']);
    expect(contextBlocks([], diff, context)).toEqual([]);
    expect(contextBlocks(['docs'], diff, undefined)).toEqual([]);
    expect(blocks.reduce((n, b) => n + b.body.length, 0)).toBeLessThan(CONTEXT_LIMITS.total);
  });
});

describe('FR-AI-15: the context travels in the review input', () => {
  const context: ReviewContext = {
    docs: [{ file: 'docs/a.md', startLine: 3, endLine: 4, text: 'the rule' }],
    code: [
      {
        file: 'src/r.ts',
        name: 'handler',
        role: 'caller',
        reason: 'calls apply, which this change edits',
        startLine: 1,
        endLine: 2,
        text: '   1  a\n   2  b',
      },
    ],
    scannedFiles: 2,
  };
  const build = (ctx: ReviewContext) =>
    buildReviewInput({
      diff: diffOf('a.ts', '@@ -1,1 +1,2 @@\n x\n+y'),
      files: [{ path: 'a.ts', content: 'x\ny\n' }],
      context: ctx,
    });
  const doc = context.docs[0]!;

  it('is kept by the builder and accepted by the validator after a round trip', () => {
    const input = build(context);
    expect(parseReviewInput(JSON.parse(JSON.stringify(input)))).toEqual(input);
    expect(input.context?.docs[0]?.text).toBe('the rule');
  });

  it('removes hidden characters, and the validator rejects any that remain', () => {
    const hidden = String.fromCharCode(0x202e);
    const input = build({ ...context, docs: [{ ...doc, text: `the${hidden}rule` }] });
    expect(input.context?.docs[0]?.text).toBe('therule');
    const raw = JSON.parse(JSON.stringify(input)) as { context: { docs: { text: string }[] } };
    (raw.context.docs[0] as { text: string }).text = `the${hidden}rule`;
    expect(parseReviewInput(raw)).toBeUndefined();
  });

  it('rejects a context that is not the stage output', () => {
    const raw = JSON.parse(JSON.stringify(build(context))) as {
      context: { code: { role: string }[] };
    };
    (raw.context.code[0] as { role: string }).role = 'sibling';
    expect(parseReviewInput(raw)).toBeUndefined();
    const big = JSON.parse(JSON.stringify(build(context))) as {
      context: { docs: { text: string }[] };
    };
    (big.context.docs[0] as { text: string }).text = 'x'.repeat(CONTEXT_LIMITS.docs * 3);
    expect(parseReviewInput(big)).toBeUndefined();
  });

  it('is absent when nothing was asked for', () => {
    const input = buildReviewInput({
      diff: diffOf('a.ts', '@@ -1,1 +1,2 @@\n x\n+y'),
      files: [{ path: 'a.ts', content: 'x\ny\n' }],
    });
    expect(input.context).toBeUndefined();
    expect(parseReviewInput(JSON.parse(JSON.stringify(input)))).toEqual(input);
  });
});
