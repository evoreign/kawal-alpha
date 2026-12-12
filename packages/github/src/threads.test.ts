import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { GitHubApp } from './client.ts';

const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const repo = { owner: 'acme', name: 'shop' };

/** A fake API: records each call and answers with the next reply. */
function app(replies: unknown[], apiUrl = 'https://api.example.test') {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetchStub = (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: typeof input === 'string' || input instanceof URL ? input.toString() : input.url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    });
    return Promise.resolve(new Response(JSON.stringify(replies.shift() ?? {}), { status: 200 }));
  };
  const github = new GitHubApp({
    apiUrl,
    appId: '1',
    privateKey: PEM,
    now: () => 1_800_000_000,
    fetch: fetchStub,
  });
  return { github, calls };
}

const page = (nodes: unknown[], next: string | null) => ({
  data: {
    repository: {
      pullRequest: {
        reviewThreads: {
          pageInfo: { hasNextPage: next !== null, endCursor: next },
          nodes,
        },
      },
    },
  },
});

describe('review threads (GraphQL)', () => {
  it('lists threads across pages with their first comment', async () => {
    const thread = (id: string, resolved: boolean, comment: number) => ({
      id,
      isResolved: resolved,
      comments: { nodes: [{ databaseId: comment }] },
    });
    const { github, calls } = app([
      page([thread('T1', false, 900)], 'cursor-1'),
      page([thread('T2', true, 901)], null),
    ]);
    expect(await github.reviewThreads('t', repo, 12)).toEqual([
      { id: 'T1', resolved: false, firstCommentId: 900 },
      { id: 'T2', resolved: true, firstCommentId: 901 },
    ]);
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.example.test/graphql',
      'https://api.example.test/graphql',
    ]);
    expect((calls[1]?.body as { variables: unknown }).variables).toMatchObject({
      owner: 'acme',
      name: 'shop',
      number: 12,
      after: 'cursor-1',
    });
  });

  it('resolves and reopens a thread', async () => {
    const { github, calls } = app([{ data: {} }, { data: {} }]);
    await github.setThreadResolved('t', 'T1', true);
    await github.setThreadResolved('t', 'T1', false);
    const queries = calls.map((c) => (c.body as { query: string }).query);
    expect(queries[0]).toContain('resolveReviewThread');
    expect(queries[1]).toContain('unresolveReviewThread');
  });

  it('treats GraphQL errors as failures, without the token', async () => {
    const { github } = app([{ errors: [{ type: 'FORBIDDEN', message: 'no' }] }]);
    const error = await github.setThreadResolved('ghs_secret', 'T1', true).catch((e: unknown) => e);
    expect(isKawalError(error, 'GITHUB_API_FAILED')).toBe(true);
    expect((error as Error).message).toContain('FORBIDDEN');
    expect((error as Error).message).not.toContain('ghs_secret');
  });

  it('uses /api/graphql on GitHub Enterprise Server', async () => {
    const { github, calls } = app([{ data: {} }], 'https://ghes.example.test/api/v3');
    await github.setThreadResolved('t', 'T1', true);
    expect(new URL(calls[0]?.url ?? '').href).toBe('https://ghes.example.test/api/graphql');
  });
});

describe('check run buttons, references, and annotations', () => {
  it('sends the external ID, buttons, and annotations in GitHub field names', async () => {
    const { github, calls } = app([{ id: 5 }, {}]);
    await github.createCheckRun('t', repo, 'a'.repeat(40), 'Kawal', {
      status: 'queued',
      externalId: '12',
    });
    await github.updateCheckRun('t', repo, 5, {
      actions: [
        {
          label: 'Approve scan',
          description: 'Scan this pull request now',
          identifier: 'approve-scan',
        },
      ],
      output: {
        title: 't',
        summary: 's',
        annotations: [
          {
            path: 'src/a.ts',
            startLine: 3,
            endLine: 4,
            level: 'warning',
            title: 'x',
            message: 'y',
          },
        ],
      },
    });
    expect(calls[0]?.body).toMatchObject({ external_id: '12' });
    expect(calls[1]?.body).toMatchObject({
      actions: [{ label: 'Approve scan', identifier: 'approve-scan' }],
      output: {
        annotations: [
          {
            path: 'src/a.ts',
            start_line: 3,
            end_line: 4,
            annotation_level: 'warning',
            title: 'x',
            message: 'y',
          },
        ],
      },
    });
  });

  it('sends the details of an annotation as raw_details, and omits it when there are none', async () => {
    const { github, calls } = app([{}]);
    await github.updateCheckRun('t', repo, 5, {
      output: {
        title: 't',
        summary: 's',
        annotations: [
          {
            path: 'a',
            startLine: 1,
            endLine: 1,
            level: 'notice',
            title: 'x',
            message: 'y',
            details: 'how to check',
          },
          { path: 'b', startLine: 2, endLine: 2, level: 'notice', title: 'x', message: 'y' },
        ],
      },
    });
    const sent = (calls[0]?.body as { output: { annotations: Record<string, unknown>[] } }).output
      .annotations;
    expect(sent[0]).toMatchObject({ raw_details: 'how to check' });
    expect(sent[1]).not.toHaveProperty('raw_details');
  });

  it('refuses more buttons or annotations than GitHub takes', async () => {
    const { github } = app([]);
    const action = { label: 'a', description: 'b', identifier: 'c' };
    await expect(
      github.updateCheckRun('t', repo, 5, { actions: [action, action, action, action] }),
    ).rejects.toThrow(/at most 3/);
    const note = {
      path: 'a',
      startLine: 1,
      endLine: 1,
      level: 'notice' as const,
      title: 't',
      message: 'm',
    };
    await expect(
      github.updateCheckRun('t', repo, 5, {
        output: { title: 't', summary: 's', annotations: Array.from({ length: 51 }, () => note) },
      }),
    ).rejects.toThrow(/at most 50/);
  });

  it('replies in a review thread', async () => {
    const { github, calls } = app([{ id: 1000 }]);
    expect(await github.replyToReviewComment('t', repo, 12, 900, 'hello')).toBe(1000);
    expect(calls[0]?.url).toBe(
      'https://api.example.test/repos/acme/shop/pulls/12/comments/900/replies',
    );
  });
});
