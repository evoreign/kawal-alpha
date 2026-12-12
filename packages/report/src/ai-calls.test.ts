import { describe, expect, it } from 'vitest';

import { parseAiCallRecord, renderAiCalls } from './ai-calls.ts';
import type { AiCallView } from './ai-calls.ts';

const call = (over: Partial<AiCallView> = {}): AiCallView => ({
  headSha: 'abcdef1234567890',
  chunk: 0,
  lane: 'logic',
  model: 'vendor/model-2026-01',
  inputTokens: 1000,
  outputTokens: 200,
  costUsd: 0.0123,
  cached: false,
  retried: false,
  outcome: 'ok',
  ...over,
});

describe('FR-AI-08: the audit report lists every model call', () => {
  it('shows lane, model, tokens, cost, cache, outcome and chunk', () => {
    const text = renderAiCalls([call(), call({ lane: 'security', chunk: 1, cached: true })]);
    expect(text).toContain('chunk 0 · logic · `vendor/model-2026-01` · 1000 in / 200 out tokens');
    expect(text).toContain('$0.0123 · cache miss · ok');
    expect(text).toContain('chunk 1 · security');
    expect(text).toContain('cache hit');
  });

  it('totals match the rows, also past the row limit', () => {
    const many = Array.from({ length: 205 }, (_, i) => call({ inputTokens: i }));
    const text = renderAiCalls(many);
    expect(text).toContain('… and 5 more calls');
    expect(text).toContain('Total: 205 calls');
    const inTokens = many.reduce((t, c) => t + c.inputTokens, 0);
    expect(text).toContain(`${String(inTokens)} in / ${String(205 * 200)} out tokens, $2.5215`);
    expect(renderAiCalls([call(), call({ costUsd: 0.5 })])).toContain('$0.5123');
  });

  it('is sorted and deterministic whatever the input order', () => {
    const a = [call({ lane: 'security' }), call({ chunk: 1 }), call()];
    expect(renderAiCalls(a)).toBe(renderAiCalls([...a].toReversed()));
  });

  it('a failed call shows only its kind, and a retry is marked', () => {
    const record = JSON.stringify({
      lane: 'logic',
      model: 'm',
      outcome: 'provider_error',
      retried: true,
      detail: 'rate_limited 429: balance $3.20 for account acme-corp is low',
      costUsd: 0,
    });
    const view = parseAiCallRecord('abc', record);
    const text = renderAiCalls(view === undefined ? [] : [view]);
    expect(text).toContain('failed (rate_limited), retried');
    expect(text).not.toContain('balance');
    expect(text).not.toContain('acme');
    expect(text).not.toContain('429');
  });

  it('never shows prompt or reply text, even if a record carries it', () => {
    const record = JSON.stringify({
      lane: 'logic',
      model: 'm',
      outcome: 'ok',
      prompt: 'SECRET-PROMPT-TEXT',
      reply: 'SECRET-REPLY-TEXT',
      raw: 'SECRET-RAW',
      detail: 'SECRET-DETAIL',
    });
    const view = parseAiCallRecord('abc', record);
    expect(view).toBeDefined();
    const text = renderAiCalls(view === undefined ? [] : [view]);
    expect(text).not.toContain('SECRET');
  });

  it('shows only a known failure kind, never a provider word that is not one', () => {
    const view = parseAiCallRecord(
      'abc',
      JSON.stringify({
        lane: 'l',
        model: 'm',
        outcome: 'provider_error',
        detail: 'sk_or_v1 leaked',
      }),
    );
    expect(view?.failureKind).toBe('unknown');
  });

  it('says plainly when there are no calls, and ignores unreadable records', () => {
    expect(renderAiCalls([])).toContain('No AI model call was recorded');
    expect(parseAiCallRecord('a', 'not json')).toBeUndefined();
    expect(parseAiCallRecord('a', '[]')).toBeUndefined();
  });
});
