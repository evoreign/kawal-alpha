import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { isKawalError } from '@kawal/core';

import { GitHubApp, truncate } from './client.ts';
import { verifyWebhookSignature } from './webhook.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NOW = 1_800_000_000;

interface Call {
  method: string;
  url: string;
  authorization: string;
  body: unknown;
}

/** A GitHub API stand-in that records calls and answers each with `reply`. */
function fakeFetch(reply: (call: Call) => { status: number; body?: unknown }) {
  const calls: Call[] = [];
  const fetchStub = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const call = {
      method: init?.method ?? 'GET',
      url: typeof input === 'string' || input instanceof URL ? input.toString() : input.url,
      authorization: headers.get('authorization') ?? '',
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    calls.push(call);
    const { status, body } = reply(call);
    return Promise.resolve(
      new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status }),
    );
  };
  return { calls, fetch: fetchStub };
}

const app = (fetchStub: typeof fetch) =>
  new GitHubApp({
    apiUrl: 'https://api.example.test/',
    appId: '12345',
    privateKey: PEM,
    now: () => NOW,
    fetch: fetchStub,
  });

describe('FR-APP-01: webhook signatures', () => {
  const secret = 'a-long-random-webhook-secret';
  const body = Buffer.from('{"action":"opened"}');
  const sign = (key: string, data: Buffer) =>
    `sha256=${createHmac('sha256', key).update(data).digest('hex')}`;

  it('accepts GitHub signature of the exact body', () => {
    expect(verifyWebhookSignature(secret, body, sign(secret, body))).toBe(true);
  });

  it.each([
    ['another secret', sign('wrong-secret', body)],
    ['a changed body', sign(secret, Buffer.from('{"action":"closed"}'))],
    ['no header', undefined],
    ['the SHA-1 header format', 'sha1=0123'],
    ['upper-case hex', sign(secret, body).toUpperCase()],
  ])('rejects %s', (_label, signature) => {
    expect(verifyWebhookSignature(secret, body, signature)).toBe(false);
  });

  it('rejects everything when no secret is configured', () => {
    expect(verifyWebhookSignature('', body, sign('', body))).toBe(false);
  });
});

describe('GitHub App authentication', () => {
  it('signs a 9-minute RS256 JWT that GitHub can verify with the App public key', () => {
    const jwt = app(fakeFetch(() => ({ status: 200 })).fetch).appJwt();
    const [header = '', payload = '', signature = ''] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({
      iat: NOW - 60,
      exp: NOW + 540,
      iss: '12345',
    });
    const valid = createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(publicKey, signature, 'base64url');
    expect(valid).toBe(true);
  });

  it('asks for a token limited to the given repositories and permissions', async () => {
    const { calls, fetch: stub } = fakeFetch(() => ({
      status: 201,
      body: { token: 'ghs_test', expires_at: '2027-01-15T09:00:00Z' },
    }));
    const token = await app(stub).installationToken(42, [7], { contents: 'read' });
    expect(token).toEqual({ token: 'ghs_test', expiresAt: '2027-01-15T09:00:00Z' });
    expect(calls).toMatchObject([
      {
        method: 'POST',
        url: 'https://api.example.test/app/installations/42/access_tokens',
        authorization: expect.stringMatching(/^Bearer ey/) as string,
        body: { repository_ids: [7], permissions: { contents: 'read' } },
      },
    ]);
  });

  it('refuses an App ID or key that is not valid', () => {
    const stub = fakeFetch(() => ({ status: 200 })).fetch;
    expect(
      () =>
        new GitHubApp({ apiUrl: 'x', appId: 'abc', privateKey: PEM, now: () => NOW, fetch: stub }),
    ).toThrow(/App ID/);
    expect(
      () =>
        new GitHubApp({
          apiUrl: 'x',
          appId: '1',
          privateKey: 'not a key',
          now: () => NOW,
          fetch: stub,
        }),
    ).toThrow(/private key/);
  });
});

describe('FR-APP-03: check runs', () => {
  const repo = { owner: 'acme', name: 'shop' };

  it('creates and completes a check run, truncating an oversized summary (FR-APP-07)', async () => {
    const { calls, fetch: stub } = fakeFetch((call) =>
      call.method === 'POST' ? { status: 201, body: { id: 99 } } : { status: 200 },
    );
    const github = app(stub);
    const id = await github.createCheckRun('ghs_x', repo, 'a'.repeat(40), 'Kawal', {
      status: 'queued',
    });
    await github.updateCheckRun('ghs_x', repo, id, {
      status: 'completed',
      conclusion: 'failure',
      output: { title: 't'.repeat(300), summary: 's'.repeat(70_000) },
    });
    expect(calls[0]).toMatchObject({
      url: 'https://api.example.test/repos/acme/shop/check-runs',
      authorization: 'Bearer ghs_x',
      body: { name: 'Kawal', head_sha: 'a'.repeat(40), status: 'queued' },
    });
    const output = (calls[1]?.body as { output: { title: string; summary: string } }).output;
    expect(calls[1]?.url).toBe('https://api.example.test/repos/acme/shop/check-runs/99');
    expect([output.title.length, output.summary.length]).toEqual([255, 65_535]);
    expect(output.summary.endsWith('… (truncated)')).toBe(true);
  });

  it('reports a failed call without the token, and refuses odd repository names', async () => {
    const { fetch: stub } = fakeFetch(() => ({ status: 403 }));
    const error = await app(stub)
      .updateCheckRun('ghs_secret_token', repo, 1, { status: 'in_progress' })
      .catch((caught: unknown) => caught);
    expect(isKawalError(error, 'GITHUB_API_FAILED')).toBe(true);
    expect((error as Error).message).not.toContain('ghs_secret_token');
    await expect(
      app(stub).createCheckRun('t', { owner: '../admin', name: 'x' }, 'a', 'Kawal', {}),
    ).rejects.toThrow(/unexpected characters/);
  });

  it('revokes a token', async () => {
    const { calls, fetch: stub } = fakeFetch(() => ({ status: 204 }));
    await app(stub).revokeToken('ghs_read');
    expect(calls).toMatchObject([
      {
        method: 'DELETE',
        url: 'https://api.example.test/installation/token',
        authorization: 'Bearer ghs_read',
      },
    ]);
  });

  it('truncate leaves short text alone', () => {
    expect(truncate('short', 10)).toBe('short');
  });
});

describe('repository names in routes', () => {
  it.each(['..', '.'])('refuses the owner %j, which would change the route', async (owner) => {
    const { calls, fetch: stub } = fakeFetch(() => ({ status: 200 }));
    await expect(
      app(stub).updateCheckRun('t', { owner, name: 'x' }, 1, { status: 'queued' }),
    ).rejects.toThrow(/unexpected characters/);
    expect(calls).toEqual([]);
  });
});

describe('FR-PR-10: the accounts behind the commits of a pull request', () => {
  const repo = { owner: 'acme', name: 'shop' };
  const commit = (author: string | null, committer: string | null) => ({
    author: author === null ? {} : { login: author },
    committer: committer === null ? null : { login: committer },
  });

  it('reads author and committer logins, skips unlinked commits, lower-cases and sorts', async () => {
    const { calls, fetch: stub } = fakeFetch(() => ({
      status: 200,
      body: [commit('Maya', 'web-flow'), commit(null, null), commit('maya', 'Sam')],
    }));
    const found = await app(stub).pullRequestCommitLogins('ghs_x', repo, 12);
    expect(found).toEqual({ logins: ['maya', 'sam', 'web-flow'], truncated: false });
    expect(calls[0]?.url).toBe(
      'https://api.example.test/repos/acme/shop/pulls/12/commits?per_page=100&page=1',
    );
  });

  it("pages through to GitHub's 250-commit limit and says the listing may be cut", async () => {
    const { calls, fetch: stub } = fakeFetch((call) => {
      const page = Number(/&page=(\d)/.exec(call.url)?.[1]);
      return {
        status: 200,
        body: Array.from({ length: page < 3 ? 100 : 50 }, (_, i) =>
          commit(`u${String(page)}-${String(i)}`, null),
        ),
      };
    });
    const found = await app(stub).pullRequestCommitLogins('ghs_x', repo, 12);
    expect(calls).toHaveLength(3);
    expect(found.logins).toHaveLength(250);
    expect(found.truncated).toBe(true);
  });

  it('throws on an API error and on an unexpected answer, never "no one"', async () => {
    await expect(
      app(fakeFetch(() => ({ status: 500 })).fetch).pullRequestCommitLogins('t', repo, 12),
    ).rejects.toThrow(/GitHub/);
    await expect(
      app(fakeFetch(() => ({ status: 200, body: {} })).fetch).pullRequestCommitLogins(
        't',
        repo,
        12,
      ),
    ).rejects.toThrow(/unexpected response/);
  });
});
