import type { ReviewChunk } from '@kawal/review-input';
import { describe, expect, it } from 'vitest';

import { DEFAULT_CAPS } from './budget.ts';
import { createOpenRouterProvider } from './openrouter.ts';
import type { Transport } from './openrouter.ts';
import { createFakeProvider, fakeReply } from './provider.ts';
import type { ModelResult } from './provider.ts';
import { reviewChunk } from './review.ts';
import type { AnswerCache, ReviewChunkOptions } from './review.ts';

const chunk: ReviewChunk = {
  index: 0,
  files: [{ path: 'src/a.ts', risk: 1, numbered: '   1  const x = 1;' }],
  diff: 'diff --git a/src/a.ts b/src/a.ts\n+const x = 1;',
  chars: 60,
};
const GOOD = '[{"file":"src/a.ts","line":1,"quote":"const x = 1;","problem":"p"}]';
const price = { inputPerToken: 0.0000001, outputPerToken: 0.0000005 };

const options = (
  over: Partial<ReviewChunkOptions> & Pick<ReviewChunkOptions, 'provider'>,
): ReviewChunkOptions => ({
  chunk,
  lanes: ['security', 'logic'],
  model: 'anthropic/claude-haiku-5.5',
  price,
  maxReplyTokens: 4000,
  caps: DEFAULT_CAPS,
  spent: { pullRequestUsd: 0, monthUsd: 0 },
  ...over,
});

const memoryCache = (): AnswerCache & { readonly store: Map<string, string> } => {
  const store = new Map<string, string>();
  return {
    store,
    get: (key) => Promise.resolve(store.get(key)),
    set: (key, text) => {
      store.set(key, text);
      return Promise.resolve();
    },
  };
};

describe('FR-AI-09: the OpenRouter provider sits behind the provider interface', () => {
  const ask = { model: 'anthropic/claude-haiku-5.5', prompt: 'hello', maxReplyTokens: 100 };

  it('posts one user message at temperature 0 with a capped reply, and never holds a key', async () => {
    const seen: { path: string; body: string }[] = [];
    const transport: Transport = (request) => {
      seen.push(request);
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          model: 'anthropic/claude-haiku-5.5-20261014',
          choices: [{ message: { content: 'the reply' } }],
          usage: { prompt_tokens: 12, completion_tokens: 3, cost: 0.0004 },
        }),
      });
    };
    const result = await createOpenRouterProvider(transport).complete(ask);
    expect(result).toEqual({
      ok: true,
      reply: {
        text: 'the reply',
        modelVersion: 'anthropic/claude-haiku-5.5-20261014',
        inputTokens: 12,
        outputTokens: 3,
        costUsd: 0.0004,
      },
    });
    expect(seen[0]?.path).toBe('/chat/completions');
    expect(JSON.parse(seen[0]?.body ?? '{}')).toEqual({
      model: ask.model,
      temperature: 0,
      max_tokens: 100,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(seen[0]?.body.toLowerCase()).not.toContain('authorization');
  });

  it('turns every failure into a value: rate limit, error status, non-JSON, no text, unreachable', async () => {
    const answer = (status: number, body: string) =>
      createOpenRouterProvider(() => Promise.resolve({ status, body })).complete(ask);
    expect(await answer(429, '')).toMatchObject({ ok: false, kind: 'rate_limited' });
    expect(await answer(500, 'boom '.repeat(200))).toMatchObject({
      ok: false,
      kind: 'provider_error',
    });
    const long = await answer(500, 'boom '.repeat(200));
    expect(!long.ok && long.message.length).toBeLessThan(260);
    expect(await answer(200, 'not json')).toMatchObject({ ok: false, kind: 'provider_error' });
    expect(
      await answer(200, JSON.stringify({ choices: [{ message: { content: '' } }] })),
    ).toMatchObject({
      ok: false,
      kind: 'provider_error',
    });
    const down = createOpenRouterProvider(() => Promise.reject(new Error('socket hang up')));
    expect(await down.complete(ask)).toMatchObject({ ok: false, kind: 'unreachable' });
  });

  it('gives thinking room on top of the reply, so thinking cannot leave the answer empty', async () => {
    const bodies: unknown[] = [];
    const provider = createOpenRouterProvider((request) => {
      bodies.push(JSON.parse(request.body));
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
      });
    });
    await provider.complete({ ...ask, reasoningTokens: 1500 });
    await provider.complete({ ...ask, reasoningTokens: 0 });
    await provider.complete(ask);
    // Room only: no budget is sent, since the model takes none and the provider ignored it.
    expect(bodies[0]).toEqual(expect.objectContaining({ max_tokens: 1600 }));
    expect(bodies[0]).not.toHaveProperty('reasoning');
    expect(bodies[1]).toMatchObject({ max_tokens: 100, reasoning: { enabled: false } });
    expect(bodies[2]).toEqual(expect.objectContaining({ max_tokens: 100 }));
    expect(bodies[2]).not.toHaveProperty('reasoning');
  });

  it('says why a reply has no text: the token limit, after how much thinking', async () => {
    const empty = await createOpenRouterProvider(() =>
      Promise.resolve({
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: '' }, finish_reason: 'length' }],
          usage: { completion_tokens: 4000, completion_tokens_details: { reasoning_tokens: 4000 } },
        }),
      }),
    ).complete(ask);
    expect(empty).toMatchObject({
      ok: false,
      kind: 'provider_error',
      cutOff: true,
      usage: { inputTokens: 0, outputTokens: 4000 },
    });
    expect(!empty.ok && empty.message).toContain('token limit after 4000 tokens of thinking');
    const stopped = await createOpenRouterProvider(() =>
      Promise.resolve({
        status: 200,
        body: JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }),
      }),
    ).complete(ask);
    expect(stopped).toMatchObject({ ok: false, kind: 'provider_error' });
    expect(stopped).not.toHaveProperty('cutOff');
  });
});

describe('FR-AI-03: a provider that fails ends the lane with a reason and never throws', () => {
  it('records the failure and reports a stop, while the other lane still returns its items', async () => {
    const provider = createFakeProvider((request) =>
      request.prompt.includes('Mission: find security')
        ? { ok: false, kind: 'provider_error', message: 'down' }
        : fakeReply(GOOD),
    );
    const review = await reviewChunk(options({ provider }));
    expect(review.stopped).toBe('provider_error');
    expect(review.replies.map((r) => r.lane)).toEqual(['logic']);
    expect(review.records.map((r) => [r.lane, r.outcome])).toEqual([
      ['security', 'provider_error'],
      ['logic', 'ok'],
    ]);
  });
});

describe('FR-AI-07: an unreadable reply is asked again once, then recorded as malformed', () => {
  it('retries with the reason and accepts a good second reply', async () => {
    const provider = createFakeProvider([fakeReply('no array here'), fakeReply(GOOD)]);
    const review = await reviewChunk(options({ provider, lanes: ['combined'] }));
    expect(review.records[0]).toMatchObject({ outcome: 'ok', retried: true });
    expect(review.replies[0]?.items).toHaveLength(1);
    expect(provider.requests[1]?.prompt).toContain('could not be used');
    expect(provider.requests[1]?.prompt).toContain('no JSON array');
  });

  it('gives up after one retry and returns no items for that lane', async () => {
    const provider = createFakeProvider([fakeReply('x'), fakeReply('y')]);
    const review = await reviewChunk(options({ provider, lanes: ['combined'] }));
    expect(provider.requests).toHaveLength(2);
    expect(review.records[0]).toMatchObject({ outcome: 'malformed', retried: true });
    expect(review.replies).toEqual([]);
    expect(review.stopped).toBeUndefined();
  });
});

describe('FR-AI-06: the budget is checked before a call, for all lanes together', () => {
  it('makes no call and says which cap stopped it', async () => {
    const provider = createFakeProvider([fakeReply(GOOD)]);
    const review = await reviewChunk(
      options({ provider, spent: { pullRequestUsd: DEFAULT_CAPS.perPullRequestUsd, monthUsd: 0 } }),
    );
    expect(provider.requests).toHaveLength(0);
    expect(review.stopped).toBe('pull_request_budget');
    expect(review.records.every((r) => r.outcome === 'refused_budget')).toBe(true);
    expect(review.spentUsd).toBe(0);
  });

  it('does not let two lanes both pass a cap that only one of them fits', async () => {
    const provider = createFakeProvider([fakeReply(GOOD), fakeReply(GOOD)]);
    const one = 0.00205;
    const review = await reviewChunk(
      options({ provider, caps: { perPullRequestUsd: one * 1.5, perMonthUsd: 5 } }),
    );
    expect(provider.requests).toHaveLength(1);
    expect(review.records.map((r) => r.outcome)).toEqual(['ok', 'refused_budget']);
  });

  it('adds up what the calls cost', async () => {
    const provider = createFakeProvider([fakeReply(GOOD, 0.004), fakeReply(GOOD, 0.006)]);
    const review = await reviewChunk(options({ provider }));
    expect(review.spentUsd).toBeCloseTo(0.01, 6);
  });
});

describe('FR-AI-06: an unchanged chunk is not asked again', () => {
  it('answers from the cache the second time, at no cost, and does not cache a bad reply', async () => {
    const cache = memoryCache();
    const first = createFakeProvider([fakeReply(GOOD)]);
    await reviewChunk(options({ provider: first, lanes: ['logic'], cache }));
    expect(cache.store.size).toBe(1);

    const second = createFakeProvider([]);
    const again = await reviewChunk(options({ provider: second, lanes: ['logic'], cache }));
    expect(second.requests).toHaveLength(0);
    expect(again.records[0]).toMatchObject({ cached: true, outcome: 'ok', costUsd: 0 });
    expect(again.replies[0]?.items).toHaveLength(1);

    const badCache = memoryCache();
    await reviewChunk(
      options({
        provider: createFakeProvider([fakeReply('x'), fakeReply('y')]),
        lanes: ['logic'],
        cache: badCache,
      }),
    );
    expect(badCache.store.size).toBe(0);
  });

  it('treats a cached answer that no longer reads as a miss', async () => {
    const cache = memoryCache();
    await reviewChunk(
      options({ provider: createFakeProvider([fakeReply(GOOD)]), lanes: ['logic'], cache }),
    );
    const [key] = [...cache.store.keys()];
    cache.store.set(key ?? '', 'old format');
    const provider = createFakeProvider([fakeReply(GOOD)]);
    const review = await reviewChunk(options({ provider, lanes: ['logic'], cache }));
    expect(provider.requests).toHaveLength(1);
    expect(review.records[0]?.cached).toBe(false);
  });
});

describe('FR-AI-08: every call leaves a record without the prompt', () => {
  it('records model, version, template, prompt hash, tokens and cost, and no repository text', async () => {
    const provider = createFakeProvider([fakeReply(GOOD, 0.004)]);
    const review = await reviewChunk(options({ provider, lanes: ['logic'] }));
    const record = review.records[0];
    expect(record).toMatchObject({
      lane: 'logic',
      templateSet: 'review-v1',
      model: 'anthropic/claude-haiku-5.5',
      modelVersion: 'fake-model-1',
      inputTokens: 1000,
      outputTokens: 100,
      costUsd: 0.004,
      outcome: 'ok',
    });
    expect(record?.promptHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify(review.records)).not.toContain('const x = 1');
  });
});

describe('FR-AI-09: the provider says why a call failed', () => {
  const ask = { model: 'anthropic/claude-haiku-5.5', prompt: 'hello', maxReplyTokens: 100 };
  const answer = (status: number, body: string, retryAfterSeconds?: number) =>
    createOpenRouterProvider(() =>
      Promise.resolve({
        status,
        body,
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      }),
    ).complete(ask);

  it('tells a rate limit, an empty account, a rejected key and a server error apart', async () => {
    expect(await answer(429, '{}', 12)).toMatchObject({
      kind: 'rate_limited',
      status: 429,
      retryAfterSeconds: 12,
    });
    expect(await answer(402, '{"error":{"message":"Insufficient credits"}}')).toMatchObject({
      kind: 'out_of_credits',
      status: 402,
      message: 'Insufficient credits',
    });
    expect(await answer(401, '{"error":{"message":"No auth credentials found"}}')).toMatchObject({
      kind: 'unauthorized',
      status: 401,
    });
    expect(await answer(403, '')).toMatchObject({ kind: 'unauthorized', status: 403 });
    expect(await answer(502, 'bad gateway')).toMatchObject({
      kind: 'provider_error',
      status: 502,
      message: 'The provider answered 502.',
    });
  });

  it('reads an error the provider put inside a 200 reply', async () => {
    const body = '{"error":{"message":"Provider returned error","code":503}}';
    expect(await answer(200, body)).toMatchObject({
      ok: false,
      kind: 'provider_error',
      status: 503,
      message: 'Provider returned error',
    });
    expect(await answer(200, '{"error":{"message":"slow down","code":429}}')).toMatchObject({
      kind: 'rate_limited',
    });
  });

  it('tells a timeout from a network failure', async () => {
    const timeout = new Error('The operation timed out');
    timeout.name = 'TimeoutError';
    const slow = createOpenRouterProvider(() => Promise.reject(timeout));
    expect(await slow.complete(ask)).toMatchObject({ ok: false, kind: 'timeout' });
    const down = createOpenRouterProvider(() => Promise.reject(new Error('socket hang up')));
    expect(await down.complete(ask)).toMatchObject({ ok: false, kind: 'unreachable' });
  });
});

describe('FR-AI-03: a temporary failure is retried after a wait; a lasting one is not', () => {
  const limited: ModelResult = {
    ok: false,
    kind: 'rate_limited',
    message: 'slow down',
    status: 429,
  };
  const run = (script: ModelResult[], waits: number[] = []) => {
    const provider = createFakeProvider(script);
    return {
      provider,
      waits,
      review: reviewChunk(
        options({
          provider,
          lanes: ['combined'],
          sleep: (ms) => {
            waits.push(ms);
            return Promise.resolve();
          },
        }),
      ),
    };
  };

  it('retries a rate limit and then succeeds, waiting as long as the provider asked', async () => {
    const asked: ModelResult = { ...limited, retryAfterSeconds: 9 };
    const { review, provider, waits } = run([asked, fakeReply(GOOD)]);
    const result = await review;
    expect(provider.requests).toHaveLength(2);
    expect(waits).toEqual([9000]);
    expect(result.records[0]).toMatchObject({ outcome: 'ok', retried: true });
    expect(result.stopped).toBeUndefined();
  });

  it('retries a server error, but at most twice, then stops with what went wrong', async () => {
    const broken: ModelResult = {
      ok: false,
      kind: 'provider_error',
      message: 'Upstream',
      status: 503,
    };
    const { review, provider, waits } = run([broken, broken, broken, fakeReply(GOOD)]);
    const result = await review;
    expect(provider.requests).toHaveLength(3);
    expect(waits).toEqual([2000, 4000]);
    expect(result.stopped).toBe('provider_error');
    expect(result.failure).toEqual({ kind: 'provider_error', status: 503, message: 'Upstream' });
    expect(result.records[0]?.detail).toBe('provider_error 503: Upstream');
  });

  it('does not retry an empty account, a rejected key, or an error that is not the server’s', async () => {
    for (const failure of [
      { ok: false, kind: 'out_of_credits', message: 'no credit', status: 402 },
      { ok: false, kind: 'unauthorized', message: 'bad key', status: 401 },
      { ok: false, kind: 'provider_error', message: 'bad request', status: 400 },
    ] as const) {
      const { review, provider, waits } = run([failure, fakeReply(GOOD)]);
      const result = await review;
      expect(provider.requests).toHaveLength(1);
      expect(waits).toEqual([]);
      expect(result.failure?.kind).toBe(failure.kind);
    }
  });

  it('retries a timeout and a network failure', async () => {
    const { review, provider } = run([
      { ok: false, kind: 'timeout', message: 'slow' },
      { ok: false, kind: 'unreachable', message: 'down' },
      fakeReply(GOOD),
    ]);
    const result = await review;
    expect(provider.requests).toHaveLength(3);
    expect(result.records[0]).toMatchObject({ outcome: 'ok', retried: true });
  });
});

describe('FR-AI-06: asking again for an unreadable reply is checked against the caps', () => {
  it('does not ask again when the second paid call would not fit, and says so', async () => {
    const provider = createFakeProvider([fakeReply('no array here'), fakeReply(GOOD)]);
    // Room for one call, not for two.
    const review = await reviewChunk(
      options({
        provider,
        lanes: ['combined'],
        caps: { perPullRequestUsd: 0.003, perMonthUsd: 5 },
      }),
    );
    expect(provider.requests).toHaveLength(1);
    expect(review.records[0]).toMatchObject({ outcome: 'malformed', retried: false });
    expect(review.records[0]?.detail).toContain(
      'Not asked again: it would exceed the spending limit.',
    );
  });

  it('still asks again when there is room', async () => {
    const provider = createFakeProvider([fakeReply('no array here'), fakeReply(GOOD)]);
    const review = await reviewChunk(options({ provider, lanes: ['combined'] }));
    expect(provider.requests).toHaveLength(2);
    expect(review.records[0]).toMatchObject({ outcome: 'ok', retried: true });
  });
});

describe('FR-AI-03: a retry never waits longer than 30 seconds, whatever the provider asks', () => {
  it('caps a Retry-After of an hour', async () => {
    const waits: number[] = [];
    const hour: ModelResult = {
      ok: false,
      kind: 'rate_limited',
      message: 'slow down',
      status: 429,
      retryAfterSeconds: 3600,
    };
    const provider = createFakeProvider([hour, hour, hour]);
    await reviewChunk(
      options({
        provider,
        lanes: ['combined'],
        sleep: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
      }),
    );
    expect(waits).toEqual([30_000, 30_000]);
  });
});

describe('FR-AI-06: a retry needs room under the caps, like any paid call', () => {
  it('does not retry a rate limit when a second call would not fit, and reports the failure', async () => {
    const limited: ModelResult = {
      ok: false,
      kind: 'rate_limited',
      message: 'slow down',
      status: 429,
    };
    const provider = createFakeProvider([limited, fakeReply(GOOD)]);
    const waits: number[] = [];
    const review = await reviewChunk(
      options({
        provider,
        lanes: ['combined'],
        caps: { perPullRequestUsd: 0.003, perMonthUsd: 5 },
        sleep: (ms) => {
          waits.push(ms);
          return Promise.resolve();
        },
      }),
    );
    expect(provider.requests).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(review.stopped).toBe('provider_error');
    expect(review.failure?.kind).toBe('rate_limited');
  });

  it('does not retry a provider error that has no status: only a 5xx is the provider’s to fix', async () => {
    const provider = createFakeProvider([
      { ok: false, kind: 'provider_error', message: 'down' },
      fakeReply(GOOD),
    ]);
    const review = await reviewChunk(options({ provider, lanes: ['combined'] }));
    expect(provider.requests).toHaveLength(1);
    expect(review.stopped).toBe('provider_error');
  });
});

describe('FR-AI-03: a reply that thinking cut off is asked again once, with thinking off', () => {
  // Seen in production on a large chunk: 16,000 tokens of thinking and no text.
  const cutOff: ModelResult = {
    ok: false,
    kind: 'provider_error',
    message: 'The provider reply has no text. It stopped at the token limit.',
    cutOff: true,
    usage: { inputTokens: 1000, outputTokens: 16_000 },
  };

  it('asks again with thinking off, gets the answer, and charges both calls', async () => {
    const provider = createFakeProvider([cutOff, fakeReply(GOOD)]);
    const review = await reviewChunk(
      options({ provider, lanes: ['combined'], reasoningTokens: 12_000 }),
    );
    expect(provider.requests.map((r) => r.reasoningTokens)).toEqual([12_000, 0]);
    expect(review.stopped).toBeUndefined();
    expect(review.replies[0]?.items).toHaveLength(1);
    expect(review.records[0]).toMatchObject({ outcome: 'ok', retried: true });
    expect(review.records[0]?.detail).toContain('thinking off');
    // The cut-off reply was billed: 1,000 in and 16,000 out at the test price, plus the answer.
    expect(review.spentUsd).toBeCloseTo(0.0001 + 0.008 + 0.005, 6);
  });

  it('does not ask again when thinking was already off', async () => {
    const provider = createFakeProvider([cutOff, fakeReply(GOOD)]);
    const review = await reviewChunk(
      options({ provider, lanes: ['combined'], reasoningTokens: 0 }),
    );
    expect(provider.requests).toHaveLength(1);
    expect(review.stopped).toBe('provider_error');
  });

  it('does not ask again when a second call would not fit the caps, and still charges the first', async () => {
    const provider = createFakeProvider([cutOff, fakeReply(GOOD)]);
    const review = await reviewChunk(
      options({
        provider,
        lanes: ['combined'],
        reasoningTokens: 12_000,
        caps: { perPullRequestUsd: 0.012, perMonthUsd: 5 },
      }),
    );
    expect(provider.requests).toHaveLength(1);
    expect(review.stopped).toBe('provider_error');
    expect(review.records[0]).toMatchObject({ outcome: 'provider_error' });
    expect(review.spentUsd).toBeCloseTo(0.0081, 6);
  });

  it('counts what the lane already spent before asking a third time', async () => {
    // Each call is planned at about 0.0082. Cut off, then an unreadable answer with thinking off: a
    // re-ask would fit next to the first call alone, but not once the thinking-off ask is reserved.
    const provider = createFakeProvider([cutOff, fakeReply('not an answer'), fakeReply(GOOD)]);
    const review = await reviewChunk(
      options({
        provider,
        lanes: ['combined'],
        reasoningTokens: 12_000,
        caps: { perPullRequestUsd: 0.02, perMonthUsd: 5 },
      }),
    );
    expect(provider.requests.map((r) => r.reasoningTokens)).toEqual([12_000, 0]);
    expect(review.records[0]).toMatchObject({ outcome: 'malformed' });
    expect(review.spentUsd).toBeLessThanOrEqual(0.02);
  });

  it('lets lanes asking side by side share the room, so only one more call fits', async () => {
    // Both lanes are cut off; the caps hold three planned calls, so only one lane may ask again.
    const provider = createFakeProvider((request) =>
      request.reasoningTokens === 0 ? fakeReply(GOOD) : cutOff,
    );
    const review = await reviewChunk(
      options({
        provider,
        reasoningTokens: 12_000,
        caps: { perPullRequestUsd: 0.026, perMonthUsd: 5 },
      }),
    );
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests.filter((r) => r.reasoningTokens === 0)).toHaveLength(1);
    expect(review.records.map((r) => r.outcome).toSorted()).toEqual(['ok', 'provider_error']);
  });

  it('does not ask again for a reply with no text that was not cut off', async () => {
    const provider = createFakeProvider([
      { ok: false, kind: 'provider_error', message: 'The provider reply has no text.' },
      fakeReply(GOOD),
    ]);
    const review = await reviewChunk(
      options({ provider, lanes: ['combined'], reasoningTokens: 12_000 }),
    );
    expect(provider.requests).toHaveLength(1);
    expect(review.stopped).toBe('provider_error');
  });
});

describe('A1: the cache is read before the fuse', () => {
  it('answers from the cache even when the pull request is already at its cap, and charges only the misses', async () => {
    const cache = memoryCache();
    // Warm only the logic lane.
    await reviewChunk(
      options({ provider: createFakeProvider([fakeReply(GOOD)]), lanes: ['logic'], cache }),
    );
    const atCap = { perPullRequestUsd: 0.1, perMonthUsd: 5 };
    const spent = { pullRequestUsd: 0.1, monthUsd: 0 };

    const cachedOnly = createFakeProvider([]);
    const warm = await reviewChunk(
      options({ provider: cachedOnly, lanes: ['logic'], cache, caps: atCap, spent }),
    );
    expect(cachedOnly.requests).toHaveLength(0);
    expect(warm.stopped).toBeUndefined();
    expect(warm.records[0]).toMatchObject({ cached: true, outcome: 'ok' });

    // With a lane that misses, that lane is refused by the fuse, and the cached one is still answered.
    const mixed = await reviewChunk(
      options({
        provider: createFakeProvider([fakeReply(GOOD)]),
        lanes: ['logic', 'security'],
        cache,
        caps: atCap,
        spent,
      }),
    );
    expect(mixed.stopped).toBe('pull_request_budget');
    expect(mixed.replies.map((r) => r.lane)).toEqual(['logic']);
  });
});

describe('B14: a provider that reports no cost is charged by its tokens', () => {
  it('records price times tokens, not zero', async () => {
    const provider = createFakeProvider([
      {
        ok: true,
        reply: { text: GOOD, modelVersion: 'm', inputTokens: 1000, outputTokens: 100 },
      },
    ]);
    const review = await reviewChunk(options({ provider, lanes: ['logic'] }));
    const expected = 1000 * price.inputPerToken + 100 * price.outputPerToken;
    expect(review.records[0]?.costUsd).toBeCloseTo(expected, 10);
    expect(review.spentUsd).toBeCloseTo(expected, 10);
  });

  it('keeps a cost the provider did report, even a zero one', async () => {
    const review = await reviewChunk(
      options({ provider: createFakeProvider([fakeReply(GOOD, 0)]), lanes: ['logic'] }),
    );
    expect(review.spentUsd).toBe(0);
  });
});

describe('FR-AI-06: a cacheable prefix is marked, and one lane runs first to warm it', () => {
  const big: ReviewChunk = {
    ...chunk,
    diff: `diff --git a/src/a.ts b/src/a.ts\n+${'x'.repeat(3000)}`,
  };

  it('sends the shared prefix as a marked block and the rest as a second block', async () => {
    const bodies: string[] = [];
    const provider = createOpenRouterProvider((request) => {
      bodies.push(request.body);
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({
          choices: [{ message: { content: GOOD } }],
          usage: {
            prompt_tokens: 900,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 800 },
          },
        }),
      });
    });
    const review = await reviewChunk(options({ provider, chunk: big, template: 'v2' }));
    const content = (JSON.parse(bodies[0] ?? '{}') as { messages: { content: unknown }[] })
      .messages[0]?.content as { text: string; cache_control?: unknown }[];
    expect(content).toHaveLength(2);
    expect(content[0]?.cache_control).toEqual({ type: 'ephemeral' });
    expect(content[1]?.cache_control).toBeUndefined();
    expect(review.records.every((r) => r.cachedTokens === 800)).toBe(true);
  });

  it('keeps the plain string for v1, and starts the second lane only after the first answered', async () => {
    const order: string[] = [];
    const provider = createFakeProvider((request) => {
      order.push(request.sharedPrefix === undefined ? 'plain' : 'prefixed');
      return fakeReply(GOOD);
    });
    await reviewChunk(options({ provider, chunk: big }));
    expect(order).toEqual(['plain', 'plain']);
    let running = 0;
    let overlap = false;
    const slow = {
      complete: async () => {
        running += 1;
        overlap = overlap || running > 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return fakeReply(GOOD);
      },
    };
    await reviewChunk(options({ provider: slow, chunk: big, template: 'v2' }));
    expect(overlap).toBe(false);
  });

  it('plans every lane at full input price, so a cache hit is never assumed against the cap', async () => {
    const huge: ReviewChunk = {
      ...chunk,
      diff: `diff --git a/src/a.ts b/src/a.ts
+${'x'.repeat(300_000)}`,
    };
    const provider = createFakeProvider(() => fakeReply(GOOD, 0.001));
    // About 0.0145 USD for the warming lane and 0.012 for the next at full price; the next would be
    // about 0.003 if a cache hit were assumed, and two lanes would then fit under 0.02.
    const review = await reviewChunk(
      options({
        provider,
        chunk: huge,
        template: 'v2',
        caps: { perPullRequestUsd: 0.02, perMonthUsd: 5 },
      }),
    );
    expect(review.stopped).toBe('pull_request_budget');
    expect(provider.requests).toHaveLength(1);
  });
});

describe('NFR-09: the warm-up lane and the other lanes are timed apart, using the caller clock', () => {
  const big: ReviewChunk = {
    ...chunk,
    diff: `diff --git a/src/a.ts b/src/a.ts\n+${'x'.repeat(3000)}`,
  };
  const ticking = () => {
    let at = 0;
    return () => (at += 10);
  };

  it('reports the warm-up lane, then the rest', async () => {
    const provider = createFakeProvider(() => fakeReply(GOOD));
    const review = await reviewChunk(
      options({ provider, chunk: big, template: 'v2', now: ticking() }),
    );
    expect(review.millis).toEqual({ warm: 10, lanes: 10 });
  });

  it('reports no warm-up time when no lane warms the cache', async () => {
    const provider = createFakeProvider(() => fakeReply(GOOD));
    const review = await reviewChunk(options({ provider, now: ticking() }));
    expect(review.millis).toEqual({ warm: 0, lanes: 10 });
  });

  it('times nothing without a clock', async () => {
    const provider = createFakeProvider(() => fakeReply(GOOD));
    expect((await reviewChunk(options({ provider }))).millis).toBeUndefined();
  });
});
