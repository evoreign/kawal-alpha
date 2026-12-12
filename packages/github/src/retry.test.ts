import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { GitHubApp } from './client.ts';

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const NOW = 1_800_000_000;
const repo = { owner: 'acme', name: 'shop' };

type Reply = { status: number; headers?: Record<string, string>; body?: unknown } | 'network';

/** A fake API answering with `replies` in order; records the methods called and the waits. */
function app(replies: Reply[]) {
  const methods: string[] = [];
  const waits: number[] = [];
  const fetchStub = (_input: string | URL | Request, init?: RequestInit) => {
    methods.push(init?.method ?? 'GET');
    const reply = replies.shift() ?? { status: 200 };
    if (reply === 'network') {
      return Promise.reject(new Error('socket hang up'));
    }
    return Promise.resolve(
      new Response(reply.status === 204 ? null : JSON.stringify(reply.body ?? {}), {
        status: reply.status,
        headers: reply.headers ?? {},
      }),
    );
  };
  const github = new GitHubApp({
    apiUrl: 'https://api.example.test',
    appId: '1',
    privateKey: PEM,
    now: () => NOW,
    fetch: fetchStub,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  return { github, methods, waits };
}

const failure = (promise: Promise<unknown>) => promise.catch((error: unknown) => error);

describe("FR-APP-06: GitHub's rate limits and brief outages", () => {
  it('waits as long as GitHub asks on a secondary rate limit, then retries any request', async () => {
    const { github, methods, waits } = app([
      { status: 403, headers: { 'retry-after': '7' } },
      { status: 201, body: { id: 1000 } },
    ]);
    expect(await github.createIssueComment('t', repo, 12, 'hello')).toBe(1000);
    expect([methods, waits]).toEqual([['POST', 'POST'], [7000]]);
  });

  it('waits until the primary rate limit resets, at most a minute', async () => {
    const { github, waits } = app([
      {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW + 12) },
      },
      {
        status: 429,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW + 3600) },
      },
      { status: 200, body: { size: 5 } },
    ]);
    expect(await github.repositorySizeKb('t', repo)).toBe(5);
    expect(waits).toEqual([12_000, 60_000]);
  });

  it('retries an outage for a request that is safe to repeat, with growing pauses', async () => {
    const { github, waits } = app(['network', { status: 502 }, { status: 200, body: { size: 9 } }]);
    expect(await github.repositorySizeKb('t', repo)).toBe(9);
    expect(waits).toEqual([1000, 2000]);
  });

  it('does not repeat a request that creates something after an outage', async () => {
    const { github, methods } = app([{ status: 502 }, { status: 201, body: { id: 1 } }]);
    const error = await failure(github.createIssueComment('t', repo, 12, 'hello'));
    expect(isKawalError(error, 'GITHUB_API_FAILED')).toBe(true);
    expect(methods).toEqual(['POST']); // posted once: no duplicate comment
  });

  it('does not retry a missing permission, and gives up after three tries', async () => {
    const forbidden = app([{ status: 403 }]);
    await failure(forbidden.github.repositorySizeKb('t', repo));
    expect(forbidden.methods).toHaveLength(1);

    const down = app([{ status: 503 }, { status: 503 }, { status: 503 }, { status: 200 }]);
    const error = await failure(down.github.repositorySizeKb('t', repo));
    expect(down.methods).toHaveLength(3);
    expect((error as Error).message).toContain('status 503');
  });

  it('retries an update to a check run GitHub cannot find yet, and no other 404', async () => {
    const fresh = app([{ status: 404 }, { status: 200 }]);
    await fresh.github.updateCheckRun('t', repo, 5, { status: 'in_progress' });
    expect([fresh.methods, fresh.waits]).toEqual([['PATCH', 'PATCH'], [1000]]);

    const missing = app([{ status: 404 }]);
    const error = await failure(missing.github.repositorySizeKb('t', repo));
    expect((error as Error).message).toContain('status 404');
    expect(missing.methods).toEqual(['GET']);
  });

  it('retries token requests and GraphQL, which are safe to repeat', async () => {
    const { github, methods } = app([
      { status: 503 },
      { status: 201, body: { token: 'ghs_x', expires_at: '2027-01-01T00:00:00Z' } },
      { status: 504 },
      { status: 200, body: { data: {} } },
    ]);
    await github.installationToken(1, [7], { checks: 'write' });
    await github.setThreadResolved('t', 'T1', true);
    expect(methods).toEqual(['POST', 'POST', 'POST', 'POST']);
  });
});

describe('FR-APP-12: reacting to a command comment', () => {
  const calls: { url: string; method: string; body: string }[] = [];
  const reacting = (status: number) => {
    calls.length = 0;
    const github = new GitHubApp({
      apiUrl: 'https://api.example.test',
      appId: '1',
      privateKey: PEM,
      now: () => NOW,
      fetch: (input, init) => {
        calls.push({
          url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? init.body : '',
        });
        return Promise.resolve(new Response(JSON.stringify({ id: 1 }), { status }));
      },
      sleep: () => Promise.resolve(),
    });
    return github.createIssueCommentReaction('t', repo, 77, 'eyes');
  };

  it.each([200, 201])('posts the reaction once and counts %i as success', async (status) => {
    await reacting(status);
    expect(calls).toEqual([
      {
        url: 'https://api.example.test/repos/acme/shop/issues/comments/77/reactions',
        method: 'POST',
        body: '{"content":"eyes"}',
      },
    ]);
  });

  it.each([403, 404, 502])(
    'fails with the usual error on status %i, without repeating',
    async (status) => {
      const error = await failure(reacting(status));
      expect(isKawalError(error, 'GITHUB_API_FAILED')).toBe(true);
      expect((error as Error).message).toContain(`status ${String(status)}`);
      expect(calls).toHaveLength(1);
    },
  );
});
