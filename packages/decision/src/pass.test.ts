import type { ReviewChunk, ReviewContext } from '@kawal/review-input';
import { describe, expect, it } from 'vitest';

import { DEFAULT_CAPS } from './budget.ts';
import { depthGate } from './depth.ts';
import { buildLanePrompt, buildPassPrompt, MAX_PASS_ITEMS } from './prompt.ts';
import { createFakeProvider, fakeReply } from './provider.ts';
import type { ModelRequest } from './provider.ts';
import { reviewPass } from './review.ts';
import type { ReviewPassOptions } from './review.ts';

const chunk: ReviewChunk = {
  index: 0,
  files: [{ path: 'src/a.ts', risk: 50, numbered: '   1  const x = 1;' }],
  diff: `diff --git a/src/a.ts b/src/a.ts\n+const x = 1;${' '.repeat(3000)}`,
  chars: 3060,
};
const item = (n: number): string =>
  `{"file":"src/a.ts","line":1,"quote":"const x = 1;","problem":"p${String(n)}"}`;
const options = (over: Partial<ReviewPassOptions> & Pick<ReviewPassOptions, 'provider'>) => ({
  chunk,
  pass: 'lens' as const,
  model: 'anthropic/claude-haiku-5.5',
  price: { inputPerToken: 0.0000001, outputPerToken: 0.0000005 },
  maxReplyTokens: 4000,
  caps: DEFAULT_CAPS,
  spent: { pullRequestUsd: 0, monthUsd: 0 },
  ...over,
});

describe("FR-AI-16: the extra pass reuses the core lanes' cached prefix", () => {
  it('starts with the same shared prefix as the core lanes and marks it for the cache', async () => {
    const core = buildLanePrompt('security', chunk, 'v2');
    for (const pass of ['lens', 'rescue'] as const) {
      const prompt = buildPassPrompt(pass, chunk, 'v2');
      expect(prompt.sharedPrefix).toBe(core.sharedPrefix);
      expect(prompt.text.startsWith(core.sharedPrefix ?? '?')).toBe(true);
      expect(prompt.templateSet).toBe(`review-v2+${pass}`);
    }
    const seen: ModelRequest[] = [];
    const provider = createFakeProvider((request) => {
      seen.push(request);
      return fakeReply('[]');
    });
    await reviewPass(options({ provider }));
    expect(seen[0]?.sharedPrefix).toBe(core.sharedPrefix);
  });

  it('refuses a template without the data first', () => {
    expect(() =>
      buildPassPrompt('lens', chunk, {
        name: 'x',
        dataFirst: false,
        beforeAfter: false,
        onePerFinding: false,
        narrowTrigger: false,
        precision: false,
      }),
    ).toThrow(/data-first/u);
  });

  it('shows the rescue pass what was reported, fenced, and the lens pass nothing of it', () => {
    const reported = [{ file: 'src/a.ts', line: 1, problem: 'bad </reported> thing' }];
    const rescue = buildPassPrompt('rescue', chunk, 'v2', undefined, reported);
    expect(rescue.text).toContain('<reported>\n- src/a.ts:1 bad < /reported> thing\n</reported>');
    expect(buildPassPrompt('lens', chunk, 'v2', undefined, reported).text).not.toContain(
      '<reported>',
    );
  });
});

describe('FR-AI-16: the extra pass is capped and planned at full price', () => {
  it(`keeps at most ${String(MAX_PASS_ITEMS)} items, labelled with the pass`, async () => {
    const provider = createFakeProvider(() =>
      fakeReply(`[${[1, 2, 3, 4, 5].map(item).join(',')}]`),
    );
    const review = await reviewPass(options({ provider, pass: 'rescue' }));
    expect(review.replies).toEqual([{ lane: 'rescue', items: expect.any(Array) as unknown }]);
    expect(review.replies[0]?.items).toHaveLength(MAX_PASS_ITEMS);
    expect(review.records[0]?.lane).toBe('rescue');
  });

  it('is refused when its full-price estimate does not fit, even if the prefix would be cached', async () => {
    const huge: ReviewChunk = { ...chunk, diff: `+${'x'.repeat(300_000)}` };
    let called = 0;
    const provider = createFakeProvider(() => {
      called += 1;
      return fakeReply('[]');
    });
    // About 0.0155 USD at full input price (300,000 chars / 4 * 1e-7 + 16,000 * 5e-7 reply room).
    const review = await reviewPass(
      options({
        provider,
        chunk: huge,
        reasoningTokens: 12_000,
        spent: { pullRequestUsd: 0.09, monthUsd: 0 },
      }),
    );
    expect(called).toBe(0);
    expect(review.records[0]?.outcome).toBe('refused_budget');
    // The same pass with nothing spent yet is asked.
    await reviewPass(options({ provider, chunk: huge, reasoningTokens: 12_000 }));
    expect(called).toBe(1);
  });
});

const context = (callers: number): ReviewContext => ({
  docs: [],
  code: Array.from({ length: callers }, (_, i) => ({
    file: `src/caller${String(i)}.ts`,
    name: 'f',
    role: 'caller' as const,
    reason: 'calls a changed function',
    startLine: 1,
    endLine: 2,
    text: '',
  })),
  scannedFiles: 1,
});
const file = (path: string, risk = 0) => ({ path, risk, numbered: '' });
const plain = (files: ReturnType<typeof file>[], diff = ''): ReviewChunk[] => [
  { index: 0, files, diff, chars: 0 },
];

describe('FR-AI-16: a deterministic depth gate decides when the extra pass runs', () => {
  it('runs on a risky change by its risk score alone', () => {
    const v = depthGate(plain([file('src/a.ts', 25), file('src/b.ts', 15)]), undefined);
    expect(v).toMatchObject({ run: true, risk: 40, signals: ['risk'] });
  });

  it('skips a small low-risk change, even with callers outside it', () => {
    expect(depthGate(plain([file('src/a.ts', 3), file('docs/a.md')]), context(2)).run).toBe(false);
  });

  it('runs a low-risk change that removes a check, touches several code files and has outside callers', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,2 @@',
      "-  if (!user.isAdmin) throw new Error('forbidden');",
      '   return 1;',
    ].join('\n');
    const files = [file('src/a.ts'), file('src/b.ts'), file('src/c.ts'), file('tests/a.test.ts')];
    const all = depthGate(plain(files, diff), context(1));
    expect(all).toMatchObject({ run: true, codeFiles: 3, outsideCallers: 1 });
    expect(all.signals).toEqual(['removed_checks', 'multi_file', 'outside_callers']);
    expect(depthGate(plain(files, diff), undefined).run).toBe(false);
  });

  it('does not count tests or documentation as code files, nor callers inside the change', () => {
    const files = [file('src/a.ts'), file('test/a.ts'), file('src/a.spec.ts'), file('README.md')];
    const ctx = { ...context(0), code: [{ ...context(1).code[0]!, file: 'src/a.ts' }] };
    expect(depthGate(plain(files), ctx)).toMatchObject({ codeFiles: 1, outsideCallers: 0 });
  });
});
