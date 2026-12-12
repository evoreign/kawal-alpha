import { describe, expect, it } from 'vitest';

import { KawalError } from '@kawal/core';

import { createAcknowledger } from './acknowledge.ts';
import type { AcknowledgeDeps } from './acknowledge.ts';

const payload = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    action: 'created',
    installation: { id: 1 },
    repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
    issue: { number: 12, pull_request: { url: 'x' } },
    comment: { id: 555, body: '/kawal rescan', user: { login: 'maya', type: 'User' } },
    ...overrides,
  });
const comment = (body: string, type = 'User') => ({
  comment: { id: 555, body, user: { login: 'maya', type } },
});

function setup(options: { suspended?: boolean; fail?: boolean; hang?: boolean } = {}) {
  const tokens: unknown[] = [];
  const reactions: unknown[] = [];
  const logged: string[] = [];
  const deps: AcknowledgeDeps = {
    github: {
      installationToken: (id, repositories, permissions) => {
        tokens.push({ id, repositories, permissions });
        return Promise.resolve({ token: 'secret-token', expiresAt: 'x' });
      },
      createIssueCommentReaction: (token, repo, commentId, content) => {
        reactions.push({ token, repo, commentId, content });
        if (options.hang === true) {
          return new Promise<void>(() => undefined);
        }
        return options.fail === true
          ? Promise.reject(
              new KawalError('GITHUB_API_FAILED', 'GitHub POST reactions: status 403.'),
            )
          : Promise.resolve();
      },
    },
    state: { isSuspended: () => options.suspended === true },
    log: (line) => logged.push(line),
  };
  const acknowledge = createAcknowledger(deps);
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { acknowledge, tokens, reactions, logged, settle };
}

describe('FR-APP-12: an 👀 reaction on a command comment', () => {
  it.each(['/kawal rescan', '/kawal scan', '/kawal review', '/kawal frobnicate'])(
    'reacts to %s with a token for this repository and only pull_requests: write',
    async (body) => {
      const { acknowledge, tokens, reactions, settle } = setup();
      acknowledge('issue_comment', payload(comment(body)));
      await settle();
      expect(tokens).toEqual([
        { id: 1, repositories: [7], permissions: { pull_requests: 'write' } },
      ]);
      expect(reactions).toEqual([
        {
          token: 'secret-token',
          repo: { owner: 'acme', name: 'shop' },
          commentId: 555,
          content: 'eyes',
        },
      ]);
    },
  );

  it.each([
    ['a comment that is not a command', payload(comment('looks good\n/kawal rescan'))],
    ['an edited comment', payload({ action: 'edited' })],
    ['a comment on an issue', payload({ issue: { number: 12 } })],
    ['a bot comment', payload(comment('/kawal rescan', 'Bot'))],
    ['a comment without an installation', payload({ installation: undefined })],
    ['a payload that is not JSON-shaped as expected', payload({ comment: { body: 5 } })],
  ])('does not react to %s', async (_name, body) => {
    const { acknowledge, tokens, reactions, settle } = setup();
    acknowledge('issue_comment', body);
    await settle();
    expect([tokens, reactions]).toEqual([[], []]);
  });

  it('does not react to another event, or for a suspended installation', async () => {
    const other = setup();
    other.acknowledge('pull_request', payload());
    const suspended = setup({ suspended: true });
    suspended.acknowledge('issue_comment', payload());
    await other.settle();
    expect([other.reactions, suspended.reactions, suspended.tokens]).toEqual([[], [], []]);
  });

  it('logs one line with the status, and nothing else, when GitHub refuses', async () => {
    const { acknowledge, logged, settle } = setup({ fail: true });
    acknowledge('issue_comment', payload());
    await settle();
    expect(logged).toEqual([
      'acknowledge: the 👀 reaction failed (GitHub POST reactions: status 403.)',
    ]);
    expect(logged.join('')).not.toContain('secret-token');
    expect(logged.join('')).not.toContain('/kawal');
  });

  it('logs and stays quiet on a payload it cannot read', async () => {
    const { acknowledge, logged, settle } = setup();
    acknowledge('issue_comment', '{not json');
    await settle();
    expect(logged).toEqual(['acknowledge: the 👀 reaction failed (unexpected error)']);
  });

  it('returns at once even when the reaction call hangs', () => {
    const { acknowledge } = setup({ hang: true });
    expect(() => {
      acknowledge('issue_comment', payload());
    }).not.toThrow(); // and nothing to await
  });
});
