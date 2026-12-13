import { describe, expect, it } from 'vitest';

import { renderAiSection } from './ai-section.ts';
import type { AiItemView } from './ai-section.ts';

const item = (over: Partial<AiItemView> = {}): AiItemView => ({
  file: 'src/pay.ts',
  line: 12,
  quote: 'const fee = total / 1000;',
  problem: 'The fee divides by 1000 instead of 10000.',
  lanes: ['logic'],
  origin: 'llm',
  ...over,
});
const none = { omitted: 0, notReviewed: [], diffOnly: [] } as const;

describe('FR-AI-02: AI items carry their origin tag', () => {
  it('tags an item [LLM] and one a static finding confirmed [static + LLM confirmed]', () => {
    const text = renderAiSection({
      ...none,
      items: [
        item(),
        item({ line: 20, origin: 'static_llm_confirmed', lanes: ['security', 'logic'] }),
      ],
    });
    expect(text).toContain('1. 🤖 **[LLM]** · logic · `src/pay.ts:12`');
    expect(text).toContain(
      '2. 🛡️🤖 **[static + LLM confirmed]** · security + logic · `src/pay.ts:20`',
    );
    expect(text).toContain('   > `const fee = total / 1000;`');
  });

  it('opens with a callout that says these are suspicions and never block', () => {
    const text = renderAiSection({ ...none, items: [item()] });
    expect(text.startsWith('> [!NOTE]\n> **🤖 AI review [LLM]**')).toBe(true);
    expect(text).toContain('never block a merge');
  });

  it('never calls the result clean when nothing was reported', () => {
    const text = renderAiSection({ ...none, items: [] });
    expect(text).toContain('reported nothing in the files it read');
    expect(text.toLowerCase()).not.toContain('no issues');
    expect(text.toLowerCase()).not.toContain('clean');
  });
});

describe('SEC-15: text from the model and the repository cannot act on the page', () => {
  const hostile = renderAiSection({
    ...none,
    items: [
      item({
        file: 'a</summary>.ts',
        problem: '</details> <img src=x onerror=1> ping @octocat ``` end',
        quote: 'x`; </code> @admin',
      }),
    ],
  });
  const problemLine = hostile
    .split('\n')
    .find((l) => l.startsWith('   > ') && !l.startsWith('   > `'));

  it('escapes the model prose: no markup, no fence, mentions neutralised', () => {
    expect(problemLine).toBeDefined();
    expect(problemLine).not.toMatch(/<img|<\/details>|```/u);
    expect(problemLine).toContain('`@octocat`');
  });

  it('keeps code exactly as written inside a code span whose fence is longer than any run in it', () => {
    // A backtick in the quote stays a backtick; the span is fenced with two, so it cannot close early.
    expect(hostile).toContain('``x`; </code> @admin``');
    expect(hostile).toContain('`a</summary>.ts:12`');
  });

  it('strips hidden characters from code too', () => {
    const text = renderAiSection({
      ...none,
      items: [item({ quote: `a${String.fromCodePoint(0x202e)}b` })],
    });
    expect(text).toContain('`ab`');
    expect(text).not.toContain(String.fromCodePoint(0x202e));
  });

  it('keeps a long problem to one bounded line', () => {
    const text = renderAiSection({
      ...none,
      items: [item({ problem: `${'word '.repeat(500)}\nnext line` })],
    });
    const quoted = text.split('\n').filter((l) => l.startsWith('   > ') && !l.startsWith('   > `'));
    expect(quoted).toHaveLength(1);
    expect(quoted[0]?.length).toBeLessThan(420);
  });
});

describe('FR-AI-06: what the AI did not read is named', () => {
  it('lists files not read with a reason, files read as a diff only, and items left out', () => {
    const text = renderAiSection({
      items: [item()],
      omitted: 3,
      notReviewed: [
        { path: 'pnpm-lock.yaml', reason: 'skipped' },
        { path: 'src/cache.bin', reason: 'binary' },
      ],
      diffOnly: ['src/huge.ts'],
    });
    expect(text).toContain('3 more items not shown.');
    expect(text).toContain('`pnpm-lock.yaml` (lock, generated or vendored file)');
    expect(text).toContain('`src/cache.bin` (binary)');
    expect(text).toContain('Read as a diff only (file too large): `src/huge.ts`.');
  });

  it('shortens a long list of unread files and says how many more', () => {
    const notReviewed = Array.from({ length: 14 }, (_, i) => ({
      path: `f${String(i)}.ts`,
      reason: 'over_budget',
    }));
    const text = renderAiSection({ ...none, items: [], notReviewed });
    expect(text).toContain('and 4 more.');
  });
});

describe('SEC-12: hidden secret lines are named, never shown', () => {
  it('says which files had lines hidden and that the rest was read', () => {
    const text = renderAiSection({
      ...none,
      items: [],
      redacted: [
        { path: 'src/config.ts', lines: 1 },
        { path: 'src/keys.ts', lines: 3 },
      ],
    });
    expect(text).toContain(
      'Lines with a secret were hidden from the AI review, and the rest of the file was read: `src/config.ts` (1 line), `src/keys.ts` (3 lines).',
    );
  });

  it('says nothing about hidden lines when there are none', () => {
    expect(renderAiSection({ ...none, items: [], redacted: [] })).not.toContain('hidden');
  });
});

describe('FR-AI-19: hidden because it restates a dismissed item', () => {
  it('says how many dismissed items are restatements, and never more than the dismissed count', () => {
    const base = { items: [], omitted: 0, notReviewed: [], diffOnly: [], redacted: [] };
    const text = renderAiSection({ ...base, dismissed: 2, dismissedSimilar: 1 });
    expect(text).toContain('2 dismissed');
    expect(text).toContain('1 of them is hidden because it matches an item dismissed earlier');
    expect(renderAiSection({ ...base, dismissed: 1, dismissedSimilar: 5 })).toContain(
      '1 of them is hidden',
    );
    expect(renderAiSection({ ...base, dismissed: 2 })).not.toContain('hidden because');
  });
});
