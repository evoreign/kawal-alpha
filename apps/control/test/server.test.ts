// kawal-server end to end (FR-APP-01, FR-APP-03, FR-APP-05, FR-APP-09): a signed pull_request
// webhook goes in; the check run, the token handling, the checkout, and the scan are checked
// against a fake GitHub API and a local git repository. Most tests use a stand-in for the CLI
// that records what it was given; the last one runs the real CLI (without the sandbox).
import { execFileSync } from 'node:child_process';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeProvider, fakeReply } from '@kawal/decision';
import { GitHubApp } from '@kawal/github';
import { buildReviewInput } from '@kawal/review-input';
import { ServiceState } from '@kawal/state';

import type { AiReviewConfig } from '../src/ai-config.ts';
import { loadAuthorScope } from '../src/author-scope.ts';
import { childEnv } from '../src/config.ts';
import type { ServerConfig } from '../src/config.ts';
import { createWebhookServer } from '../src/server.ts';
import { analysisKeyOf, MAX_ATTEMPTS } from '../src/pull-request.ts';
import { reconcile } from '../src/reconcile.ts';
import { vmImageName } from '../src/vm.ts';
import { vmImageInputs } from '../src/vm-inputs.ts';
import type { DisposableVm, VmProvider } from '../src/vm.ts';
import { drainInbox } from '../src/worker.ts';

// Each delivery runs git and a child process; several in one test need more than the default 5 s
// when the whole suite runs in parallel.
vi.setConfig({ testTimeout: 60_000 });

const SECRET = 'test-webhook-secret-0123456789';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const REAL_CLI = path.resolve(import.meta.dirname, '../../cli/src/main.ts');
const EXAMPLE_RESULT = path.resolve(
  import.meta.dirname,
  '../../../schemas/examples/scan-result/valid-with-finding.json',
);

let work: string;
let apiCalls: { method: string; url: string; authorization: string; body: unknown }[];
let lastReview: { body: string }[] = [];
/** Roles the fake API reports, by user. */
const roles: Record<string, string> = { maya: 'write', author1: 'write', reader: 'read' };
/** How the fake API describes pull request 12. */
let prAuthorAssociation = 'MEMBER';
let prFromFork = false;
/** The pull request's head as the fake API reports it now (pushes move it). */
let liveHead = '';
/** Heads to report on the next lookups of the pull request, before falling back to `liveHead`. */
let headLookups: string[] = [];
/** Whether the fake API reports the pull request as open. */
let prOpen = true;
/** The repository size the fake API reports, in kilobytes. */
let repoSizeKb = 100;
/** What the fake API lists for the reconciler. */
let installationSuspended = false;
/** How many check-run updates answer 404 first, as GitHub can right after a create. */
let checkRunPatch404s = 0;
let prDraft = false;
/** FR-PR-10: the commits the fake API lists for any pull request, and whether that listing fails. */
let prCommits: unknown[] = [];
let commitsFail = false;
/** FR-PR-10: other pull requests the fake API knows (listed when open, readable by number). */
let otherPulls: {
  number: number;
  open: boolean;
  headSha: string;
  draft?: boolean;
  author?: string;
}[] = [];
/** G3: how many check-run creations GitHub makes but whose reply is lost (the connection drops). */
let lostCheckRunReplies = 0;
/** Check runs the fake API has made, as listed for a commit. */
let madeRuns: { id: number; name: string; external_id: string; started_at: string }[] = [];
/** PR-B: how many token requests fail (422) first; how many completing updates fail, and how. */
let tokenFailures = 0;
let completedPatchFailures = { status: 401, count: 0 };
/** PR-B: a second repository of the installation whose pull request listing answers 403. */
let brokenRepository = false;
/** PR-H: the installation lists no repositories, or its repository listing answers 500. */
let noRepositoriesListed = false;
let repositoryListingFails = false;
/** Every page of the repository listing is full (100 each), so the listing reaches the paging limit. */
let fullRepositoryPages = false;
/** Review threads on the fake API: one per posted review comment, resolved or not. */
const threadResolved = new Map<number, boolean>();
/** Thread mutations the fake API received, e.g. `resolve 900`. */
let threadMutations: string[] = [];
let api: Server;
let webhook: Server;
let state: ServiceState;
/** The inbox's clock in milliseconds (the quiet-period tests move it). */
let clock = 0;
let deps: Parameters<typeof drainInbox>[0];
let baseSha: string;
let headSha: string;

/**
 * `fetch` for this machine's own test servers only: tests never reach the network
 * (vitest.setup.ts blocks `fetch`), so anything but 127.0.0.1 is refused.
 */
const loopbackFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname !== '127.0.0.1') {
    return Promise.reject(new Error(`not a local test server: ${url.href}`));
  }
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      { method: init?.method ?? 'GET', headers: Object.fromEntries(new Headers(init?.headers)) },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          const status = response.statusCode ?? 500;
          const body = Buffer.concat(chunks);
          resolve(new Response(status === 204 || body.length === 0 ? null : body, { status }));
        });
      },
    );
    request.on('error', reject);
    request.end(typeof init?.body === 'string' ? init.body : undefined);
  });
}) as typeof fetch;

const listen = (server: Server) =>
  new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'core.autocrlf=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();
}

/** A stand-in CLI: records its arguments, environment, and the checkout, then prints `result` and exits with `code`. */
async function fakeCli(code: number, result: unknown, reviewInput?: string): Promise<string> {
  const file = path.join(work, 'fake-cli.mjs');
  await writeFile(
    file,
    `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const dir = process.argv[3];
const app = path.join(dir, 'src', 'app.ts');
writeFileSync(${JSON.stringify(path.join(work, 'cli-record.json'))}, JSON.stringify({
  args: process.argv.slice(2),
  envKeys: Object.keys(process.env),
  app: existsSync(app) ? readFileSync(app, 'utf8') : null,
  ignored: JSON.parse(readFileSync(process.argv[process.argv.indexOf('--ignored') + 1], 'utf8')),
}));
const reviewAt = process.argv.indexOf('--review-input');
if (reviewAt >= 0) writeFileSync(process.argv[reviewAt + 1], ${JSON.stringify(reviewInput ?? '')});
process.stderr.write('kawal: scanning 1 changed file.\\n');
process.stdout.write(${JSON.stringify(JSON.stringify(result))});
process.exitCode = ${String(code)};
`,
  );
  return file;
}

beforeEach(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'kawal-server-'));
  // A repository on "GitHub": main, and a pull request branch that changes src/app.ts.
  const origin = path.join(work, 'git', 'acme', 'shop.git');
  await mkdir(origin, { recursive: true });
  git(origin, 'init', '-q', '--bare');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const clone = path.join(work, 'clone');
  await mkdir(path.join(clone, 'src'), { recursive: true });
  git(clone, 'init', '-q', '-b', 'main');
  await writeFile(path.join(clone, 'src', 'app.ts'), 'export const a = 1;\n');
  git(clone, 'add', '-A');
  git(clone, 'commit', '-q', '-m', 'base');
  baseSha = git(clone, 'rev-parse', 'HEAD');
  await writeFile(path.join(clone, 'src', 'app.ts'), 'export const a = 2;\n');
  git(clone, 'commit', '-q', '-am', 'change');
  headSha = git(clone, 'rev-parse', 'HEAD');
  liveHead = headSha;
  git(clone, 'push', '-q', origin, `${headSha}:refs/heads/feature`, `${baseSha}:refs/heads/main`);

  apiCalls = [];
  checkRunPatch404s = 0;
  lostCheckRunReplies = 0;
  madeRuns = [];
  tokenFailures = 0;
  completedPatchFailures = { status: 401, count: 0 };
  brokenRepository = false;
  prCommits = [];
  commitsFail = false;
  otherPulls = [];
  threadResolved.clear();
  threadMutations = [];
  api = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk: Buffer) => (text += chunk.toString()));
    request.on('end', () => {
      const body = text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>);
      apiCalls.push({
        method: request.method ?? '',
        url: request.url ?? '',
        authorization: request.headers.authorization ?? '',
        body,
      });
      const send = (status: number, data?: unknown) =>
        response.writeHead(status).end(data === undefined ? undefined : JSON.stringify(data));
      if (request.url?.endsWith('/access_tokens') === true && tokenFailures > 0) {
        tokenFailures -= 1;
        send(422, { message: 'Unprocessable' });
      } else if (request.url?.endsWith('/access_tokens') === true) {
        const permissions = (body?.permissions ?? {}) as Record<string, string>;
        send(201, {
          token: permissions.contents === 'read' ? 'ghs_read' : 'ghs_checks',
          expires_at: '2027-01-01T00:00:00Z',
        });
      } else if (request.method === 'POST' && request.url?.endsWith('/check-runs') === true) {
        madeRuns.push({
          id: 5 + madeRuns.length,
          name: String(body?.name),
          external_id: String(body?.external_id),
          started_at: new Date(1_800_000_000_000 - 30_000).toISOString(),
        });
        if (lostCheckRunReplies > 0) {
          lostCheckRunReplies -= 1;
          request.socket.destroy(); // made, but the reply never arrives
        } else {
          send(201, { id: madeRuns.at(-1)?.id });
        }
      } else if (
        request.method === 'GET' &&
        /\/commits\/[0-9a-f]+\/check-runs/.test(request.url ?? '')
      ) {
        send(200, { check_runs: madeRuns });
      } else if (
        request.method === 'PATCH' &&
        request.url?.includes('/check-runs/') === true &&
        body?.status === 'completed' &&
        completedPatchFailures.count > 0
      ) {
        completedPatchFailures.count -= 1;
        send(completedPatchFailures.status, { message: 'failed' });
      } else if (
        request.method === 'PATCH' &&
        request.url?.includes('/check-runs/') === true &&
        checkRunPatch404s > 0
      ) {
        checkRunPatch404s -= 1;
        send(404, { message: 'Not Found' });
      } else if (request.method === 'POST' && request.url?.endsWith('/reviews') === true) {
        lastReview = (body?.comments ?? []) as { body: string }[];
        send(200, { id: 70 });
      } else if (
        request.method === 'GET' &&
        request.url?.includes('/reviews/70/comments') === true
      ) {
        send(
          200,
          lastReview.map((comment, i) => ({ id: 900 + i, body: comment.body })),
        );
      } else if (request.method === 'POST' && /\/issues\/\d+\/comments$/.test(request.url ?? '')) {
        send(201, { id: 500 });
      } else if (request.method === 'GET' && request.url?.includes('/collaborators/') === true) {
        const user = decodeURIComponent(
          /collaborators\/([^/]+)\/permission/.exec(request.url)?.[1] ?? '',
        );
        send(200, { permission: roles[user] ?? 'none', role_name: roles[user] ?? 'none' });
      } else if (
        request.method === 'GET' &&
        request.url?.startsWith('/app/installations?') === true
      ) {
        send(200, [{ id: 1, suspended_at: installationSuspended ? '2026-10-18T00:00:00Z' : null }]);
      } else if (
        request.method === 'GET' &&
        request.url?.startsWith('/installation/repositories?') === true
      ) {
        if (repositoryListingFails) {
          send(500, { message: 'boom' });
          return;
        }
        send(200, {
          repositories: fullRepositoryPages
            ? Array.from({ length: 100 }, (_, i) => ({
                id: 7 + i,
                name: `r${String(i)}`,
                owner: { login: 'acme' },
              }))
            : noRepositoriesListed
              ? []
              : [
                  ...(brokenRepository
                    ? [{ id: 8, name: 'broken', owner: { login: 'acme' } }]
                    : []),
                  { id: 7, name: 'shop', owner: { login: 'acme' } },
                ],
        });
      } else if (request.url?.startsWith('/repos/acme/broken/pulls?state=open') === true) {
        send(403, { message: 'Resource not accessible' });
      } else if (
        request.method === 'GET' &&
        request.url?.startsWith('/repos/acme/shop/pulls?state=open') === true
      ) {
        send(200, [
          {
            number: 12,
            state: 'open',
            draft: prDraft,
            author_association: 'MEMBER',
            user: { login: 'author1' },
            head: { sha: liveHead, repo: { id: 7 } },
            base: { sha: baseSha, repo: { id: 7 } },
          },
          ...otherPulls
            .filter((p) => p.open)
            .map((p) => ({
              number: p.number,
              state: 'open',
              draft: p.draft ?? false,
              author_association: 'MEMBER',
              user: { login: p.author ?? 'author2' },
              head: { sha: p.headSha, repo: { id: 7 } },
              base: { sha: baseSha, repo: { id: 7 } },
            })),
        ]);
      } else if (request.method === 'GET' && /\/pulls\/\d+\/commits\?/.test(request.url ?? '')) {
        if (commitsFail) {
          send(500, { message: 'boom' });
        } else {
          send(200, prCommits);
        }
      } else if (
        request.method === 'GET' &&
        otherPulls.some((p) => request.url?.endsWith(`/pulls/${String(p.number)}`) === true)
      ) {
        const known = otherPulls.find((p) => request.url?.endsWith(`/pulls/${String(p.number)}`));
        send(200, {
          number: known?.number,
          state: known?.open === true ? 'open' : 'closed',
          draft: known?.draft ?? false,
          author_association: 'MEMBER',
          user: { login: known?.author ?? 'author2' },
          head: { sha: known?.headSha, repo: { id: 7 } },
          base: { sha: baseSha, ref: 'main', repo: { id: 7 } },
        });
      } else if (request.method === 'GET' && request.url === '/repos/acme/shop') {
        send(200, { size: repoSizeKb });
      } else if (request.method === 'GET' && request.url?.endsWith('/pulls/13') === true) {
        send(200, {
          number: 13,
          state: 'open',
          draft: false,
          author_association: 'MEMBER',
          user: { login: 'author2' },
          head: { sha: liveHead, repo: { id: 7 } },
          base: { sha: baseSha, ref: 'main', repo: { id: 7 } },
        });
      } else if (request.method === 'GET' && request.url?.endsWith('/pulls/12') === true) {
        send(200, {
          number: 12,
          state: prOpen ? 'open' : 'closed',
          draft: false,
          author_association: prAuthorAssociation,
          user: { login: 'author1' },
          head: { sha: headLookups.shift() ?? liveHead, repo: { id: prFromFork ? 99 : 7 } },
          base: { sha: baseSha, ref: 'main', repo: { id: 7 } },
        });
      } else if (request.method === 'POST' && request.url === '/graphql') {
        const query = typeof body?.query === 'string' ? body.query : '';
        const variables = (body?.variables ?? {}) as { id?: string };
        if (query.includes('reviewThreads')) {
          send(200, {
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: lastReview.map((_, i) => ({
                      id: `T${String(900 + i)}`,
                      isResolved: threadResolved.get(900 + i) ?? false,
                      comments: { nodes: [{ databaseId: 900 + i }] },
                    })),
                  },
                },
              },
            },
          });
        } else {
          const resolve = query.includes('mutation($id: ID!) { resolveReviewThread');
          const id = Number((variables.id ?? '').slice(1));
          threadResolved.set(id, resolve);
          threadMutations.push(`${resolve ? 'resolve' : 'reopen'} ${String(id)}`);
          send(200, { data: {} });
        }
      } else if (request.method === 'POST' && request.url?.endsWith('/replies') === true) {
        send(201, { id: 1000 });
      } else if (request.method === 'DELETE') {
        send(204);
      } else if (request.url?.endsWith('/issues/comments/404') === true) {
        send(404, {});
      } else {
        send(200, {});
      }
    });
  });
  const apiUrl = await listen(api);
  clock = 0;
  state = new ServiceState(path.join(work, 'kawal.db'), () => clock);
  const config: ServerConfig = {
    appId: '1',
    privateKey: PEM,
    webhookSecret: SECRET,
    port: 0,
    host: '127.0.0.1',
    dataDir: work,
    advisoriesDir: path.join(work, 'advisories'),
    advisoriesUpdateHours: 0,
    apiUrl,
    gitUrl: pathToFileURL(path.join(work, 'git')).href,
    cliPath: REAL_CLI,
    onError: 'neutral',
    maxRepoMb: 2048,
    reconcileMinutes: 0,
    shutdownGraceSeconds: 8,
    quietSeconds: 0,
    unsafeNoSandbox: true,
    sandbox: 'none',
    vm: { cpu: 2, memoryGB: 2 },
    vmAlways: false,
    ai: undefined,
    prScope: 'change',
    vmFetch: false,
    authors: '*',
  };
  deps = {
    state,
    github: new GitHubApp({
      apiUrl,
      appId: '1',
      privateKey: PEM,
      now: () => 1_800_000_000,
      fetch: loopbackFetch,
      sleep: () => Promise.resolve(),
    }),
    config,
    // Secrets in the server's environment must never reach git or the CLI.
    env: childEnv({ ...process.env, KAWAL_APP_ID: '1', GITHUB_TOKEN: 'ghp_leak' }),
    log: () => undefined,
  };
});

afterEach(async () => {
  state.close();
  await new Promise((resolve) => api.close(resolve));
  // A test that never delivers a webhook never starts the endpoint.
  const endpoint = webhook as Server | undefined;
  if (endpoint?.listening === true) {
    await new Promise((resolve) => endpoint.close(resolve));
  }
  await rm(work, { recursive: true, force: true });
});

const event = (overrides: { association?: string; fork?: boolean; author?: string } = {}) => ({
  action: 'opened',
  installation: { id: 1 },
  repository: { id: 7, name: 'shop', owner: { login: 'acme' }, private: true },
  pull_request: {
    number: 12,
    draft: false,
    author_association: overrides.association ?? 'MEMBER',
    ...(overrides.author === undefined ? {} : { user: { login: overrides.author } }),
    head: { sha: headSha, repo: { id: overrides.fork === true ? 99 : 7 } },
    base: { sha: baseSha, ref: 'main', repo: { id: 7 } },
  },
});

async function deliver(
  payload: unknown,
  id: string,
  secret = SECRET,
  eventName = 'pull_request',
  afterAccepted?: (event: string, payload: string) => void,
) {
  webhook = createWebhookServer(
    state,
    SECRET,
    () => undefined,
    () => undefined,
    afterAccepted,
  );
  const url = await listen(webhook);
  const body = JSON.stringify(payload);
  const response = await loopbackFetch(`${url}/webhook`, {
    method: 'POST',
    body,
    headers: {
      'x-github-event': eventName,
      'x-github-delivery': id,
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
    },
  });
  await new Promise((resolve) => webhook.close(resolve));
  return response.status;
}

const checkUpdates = () =>
  apiCalls
    .filter((call) => call.url.includes('/check-runs'))
    .map(
      (call) =>
        call.body as {
          status?: string;
          conclusion?: string;
          output?: { title: string; summary: string };
        },
    );

/**
 * Drains the inbox at the moments a failing `pull_request` delivery is tried, tried again after
 * its backoffs (30 s, 60 s), and given up on at the next start (a retried scan stays unfinished).
 */
const drainThroughRetries = async () => {
  for (const at of [0, 31_000, 100_000, 400_000]) {
    clock = at;
    await drainInbox(deps);
  }
};

/** A result with one new, blocking finding on src/app.ts line 1, as the CLI reports it for the PR. */
const findingOnApp = () => {
  const result = blockingResult();
  return {
    ...result,
    delta: { mergeBase: baseSha },
    findings: result.findings.map((f) => ({
      ...f,
      id: `taint-${f.fingerprint.slice(0, 16)}`, // as real findings are named
      location: { file: 'src/app.ts', startLine: 1, endLine: 1 },
    })),
  };
};

const blockingResult = () => {
  const example = JSON.parse(readFileSync(EXAMPLE_RESULT, 'utf8')) as {
    findings: { tier: string; status: string; title: string; fingerprint: string }[];
  };
  return {
    ...example,
    findings: example.findings.map((f) => ({ ...f, tier: 'block', status: 'new' })),
  };
};

describe('FR-APP-01: the webhook endpoint', () => {
  it('accepts a signed delivery once and rejects a bad signature', async () => {
    expect(await deliver(event(), 'd-1')).toBe(202);
    expect(await deliver(event(), 'd-1')).toBe(200); // redelivery: already seen
    expect(await deliver(event(), 'd-2', 'wrong-secret-0123456789')).toBe(401);
    expect(state.next()?.id).toBe('d-1');
    expect(state.next()).toBeUndefined();
  });
});

describe('FR-APP-03: a pull request gets a Kawal check', () => {
  it('queues, fetches with a revoked read-only token, scans, and fails the check on a blocking finding', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, blockingResult()) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);

    expect(checkUpdates().map((u) => u.status ?? u.conclusion)).toEqual([
      'queued',
      'in_progress',
      'completed',
    ]);
    const done = checkUpdates()[2];
    expect(done?.conclusion).toBe('failure');
    expect(done?.output?.title).toBe('❌ 1 blocking finding');
    expect(done?.output?.summary).toContain('| block | new |');

    // Check runs use the checks token; the read token was only used for git, then revoked. The
    // checks token is minted again after the scan, for completing and reporting (PR-B, L4).
    const tokens = apiCalls.filter((c) => c.url.endsWith('/access_tokens')).map((c) => c.body);
    const checksToken = {
      repository_ids: [7],
      permissions: { checks: 'write', pull_requests: 'write' },
    };
    expect(tokens).toEqual([
      checksToken,
      { repository_ids: [7], permissions: { contents: 'read' } },
      checksToken,
    ]);
    expect(
      apiCalls.filter((c) => c.url.includes('/check-runs')).map((c) => c.authorization),
    ).toEqual(['Bearer ghs_checks', 'Bearer ghs_checks', 'Bearer ghs_checks']);
    expect(apiCalls.find((c) => c.method === 'DELETE')?.authorization).toBe('Bearer ghs_read');

    const record = JSON.parse(await readFile(path.join(work, 'cli-record.json'), 'utf8')) as {
      args: string[];
      envKeys: string[];
      app: string;
    };
    // The ignore list is written outside the checkout, so the repository can't supply it.
    const ignoredFile = record.args[record.args.indexOf('--ignored') + 1] ?? '';
    expect(ignoredFile.startsWith(record.args[1] ?? '')).toBe(true);
    expect(path.dirname(ignoredFile)).not.toBe(record.args[1]);
    expect(record.args.slice(0, 1).concat(record.args.slice(2))).toEqual([
      'scan',
      '--base',
      baseSha,
      '--advisories-dir',
      path.join(work, 'advisories'),
      '--ignored',
      ignoredFile,
      '--no-sandbox',
      '--timings',
    ]);
    expect(record.app).toBe('export const a = 2;\n'); // the PR head was checked out
    expect(record.envKeys).not.toContain('KAWAL_APP_ID');
    expect(record.envKeys).not.toContain('GITHUB_TOKEN');
    expect(record.envKeys.filter((key) => key.startsWith('GIT_CONFIG'))).toEqual([]);
  });

  it('G1: the worker takes no new delivery once shutdown has started', async () => {
    deps = { ...deps, stop: { stopping: true, current: undefined, handedBack: undefined } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(apiCalls).toEqual([]);
    expect(state.next()?.id).toBe('d-1'); // still waiting for the next start
  });

  it('G3: a lost createCheckRun reply adopts the run GitHub created, not a second one', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(0, blockingResult()) } };
    lostCheckRunReplies = 1;
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(madeRuns).toHaveLength(1);
    // The scan went on with the adopted run (id 5): it was updated, not left "Queued".
    const updated = apiCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/check-runs/5'));
    expect(updated.length).toBeGreaterThan(0);
  });

  it('FR-APP-05: analyzes a push once, however often its event arrives', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(0, blockingResult()) } };
    await deliver(event(), 'd-1');
    await deliver({ ...event(), action: 'reopened' }, 'd-2');
    await drainInbox(deps);
    expect(
      apiCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/check-runs')),
    ).toHaveLength(1);
  });

  it('completes the check with the on_error conclusion when the scan keeps failing', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(1, {}) } };
    await deliver(event(), 'd-1');
    await drainThroughRetries();
    const done = checkUpdates().at(-1);
    expect(done).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(done?.output?.summary).toContain(String.raw`SCAN\_FAILED`);
    expect(done?.output?.summary).toContain('stopped retrying');
  });

  it('FR-APP-03: a scan that fails once is tried again and ends with its real verdict on the same check', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(1, {}) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(
      apiCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/check-runs')),
    ).toHaveLength(1);
    expect(checkUpdates().some((u) => u.status === 'completed')).toBe(false);
    expect(state.unfinishedCheckRun(analysisKeyOf(7, 12, headSha, baseSha))).toBeDefined();
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    clock = 31_000;
    await drainInbox(deps);
    expect(
      apiCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/check-runs')),
    ).toHaveLength(1);
    expect(
      checkUpdates()
        .filter((u) => u.status === 'completed')
        .at(-1),
    ).toMatchObject({
      conclusion: 'failure',
    });
    expect(state.unfinishedCheckRun(analysisKeyOf(7, 12, headSha, baseSha))).toBeUndefined();
  });

  it('FR-APP-03: a scan whose analyzer failed completes the check as incomplete, not as a pass', async () => {
    const incomplete = {
      ...findingOnApp(),
      findings: [],
      analyzers: [{ id: 'secrets', status: 'failed', reason: 'gitleaks crashed' }],
    };
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(0, incomplete) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const done = checkUpdates().filter((u) => u.status === 'completed');
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ conclusion: 'neutral' });
    expect(done[0]?.output?.title).toBe('⚠️ Scan incomplete: secrets check failed');
    expect(done[0]?.output?.title).not.toContain('✅');
  });

  it('FR-APP-03: a scan that keeps failing is given up on with the on_error conclusion and its reason', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(1, {}) } };
    await deliver(event(), 'd-1');
    await drainThroughRetries();
    const completed = checkUpdates().filter((u) => u.status === 'completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ conclusion: 'neutral' });
    expect(completed[0]?.output?.summary).toContain('stopped retrying');
    expect(completed[0]?.output?.summary).toContain(String.raw`SCAN\_FAILED`);
    expect(state.unfinishedCheckRun(analysisKeyOf(7, 12, headSha, baseSha))).toBeUndefined();
  });

  it('FR-APP-03: a scan started by a command is not retried, so its failure completes the check at once', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(1, {}) } };
    await deliver(
      {
        action: 'created',
        installation: { id: 1 },
        repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
        issue: { number: 12, pull_request: { url: 'x' } },
        comment: { body: '/kawal rescan', user: { login: 'maya', type: 'User' } },
      },
      'c-1',
      SECRET,
      'issue_comment',
    );
    await drainInbox(deps);
    const done = checkUpdates().filter((u) => u.status === 'completed');
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ conclusion: 'neutral' });
    expect(done[0]?.output?.summary).toContain(String.raw`SCAN\_FAILED`);
  });

  it('FR-APP-03: a verdict whose full report GitHub rejects still completes the check with that verdict', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    completedPatchFailures = { status: 422, count: 1 }; // the update with the summary and annotations
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const completed = checkUpdates().filter((u) => u.status === 'completed');
    expect(completed.at(-1)).toMatchObject({ conclusion: 'failure' });
    expect(completed.at(-1)?.output?.summary).toContain('did not accept the full report');
    expect(completed.some((u) => u.conclusion === 'neutral')).toBe(false);
    expect(state.unfinishedCheckRun(analysisKeyOf(7, 12, headSha, baseSha))).toBeUndefined();
  });

  it('FR-APP-03: when every completion fails, a retried delivery stays open and the next try completes it', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    completedPatchFailures = { status: 422, count: 100 };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(state.unfinishedCheckRun(analysisKeyOf(7, 12, headSha, baseSha))).toBeDefined();
    expect(checkUpdates().some((u) => u.conclusion === 'neutral')).toBe(false);
    completedPatchFailures = { status: 422, count: 0 };
    clock = 31_000;
    await drainInbox(deps);
    expect(
      checkUpdates()
        .filter((u) => u.status === 'completed')
        .at(-1),
    ).toMatchObject({
      conclusion: 'failure',
    });
    expect(state.unfinishedCheckRun(analysisKeyOf(7, 12, headSha, baseSha))).toBeUndefined();
  });

  it('FR-APP-09: waits for a maintainer on a fork PR by a first-time contributor, without fetching', async () => {
    await deliver(event({ association: 'FIRST_TIME_CONTRIBUTOR', fork: true }), 'd-1');
    await drainInbox(deps);
    expect(checkUpdates().at(-1)).toMatchObject({
      status: 'completed',
      conclusion: 'action_required',
      output: { title: 'Waiting for a maintainer' },
    });
    expect(
      apiCalls.some(
        (c) =>
          (c.body as { permissions?: unknown } | undefined)?.permissions !== undefined &&
          JSON.stringify(c.body).includes('contents'),
      ),
    ).toBe(false);
  });

  it('runs the real CLI on the checkout', async () => {
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const done = checkUpdates().at(-1);
    expect(done).toMatchObject({
      status: 'completed',
      conclusion: 'success',
      output: { title: '✅ No new findings' },
    });
    expect(done?.output?.summary).toContain('in 1 changed file');
    // A clean pull request gets the check only: no review and no summary comment.
    expect(
      apiCalls.filter((c) => c.url.includes('/issues/') || c.url.includes('/reviews')),
    ).toEqual([]);
  }, 60_000);
});

describe('FR-PR-06: findings are tracked across pushes', () => {
  /** Adds a commit to the PR branch on "GitHub" and returns its ID. */
  async function push(content: string): Promise<string> {
    const clone = path.join(work, 'clone');
    await writeFile(path.join(clone, 'src', 'app.ts'), content);
    git(clone, 'commit', '-q', '-am', 'push');
    const sha = git(clone, 'rev-parse', 'HEAD');
    git(
      clone,
      'push',
      '-q',
      path.join(work, 'git', 'acme', 'shop.git'),
      `${sha}:refs/heads/feature`,
    );
    liveHead = sha;
    return sha;
  }
  const at = (sha: string) => {
    const payload = event();
    return {
      ...payload,
      action: 'synchronize',
      pull_request: { ...payload.pull_request, head: { ...payload.pull_request.head, sha } },
    };
  };
  const calls = (method: string, part: string) =>
    apiCalls.filter((c) => c.method === method && c.url.includes(part));

  it('comments once on a new finding, stays quiet while it is open, and marks it fixed (FR-PR-07: one summary)', async () => {
    // Push 1: the finding appears.
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const [review] = calls('POST', '/pulls/12/reviews');
    const comments = (review?.body as { comments: { path: string; line?: number; body: string }[] })
      .comments;
    expect(comments).toMatchObject([{ path: 'src/app.ts', line: 1, side: 'RIGHT' }]);
    expect(comments[0]?.body).toContain('**block · risk');
    expect(calls('POST', '/issues/12/comments')).toHaveLength(1);
    expect((calls('POST', '/issues/12/comments')[0]?.body as { body: string }).body).toContain(
      '❌ **1 blocking finding**',
    );

    // Push 2: still there. No new review or comment; the summary is edited in place.
    const second = await push('export const a = 3;\n');
    await deliver(at(second), 'd-2');
    await drainInbox(deps);
    expect(calls('POST', '/pulls/12/reviews')).toHaveLength(1);
    expect(calls('POST', '/issues/12/comments')).toHaveLength(1);
    expect(calls('PATCH', '/issues/comments/500')).toHaveLength(1);

    // Push 3: fixed. The finding's comment is marked fixed; the summary says so.
    const third = await push('export const a = 4;\n');
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(at(third), 'd-3');
    await drainInbox(deps);
    const [fixed] = calls('PATCH', '/pulls/comments/900');
    expect((fixed?.body as { body: string }).body).toContain(
      `✅ **Fixed in ${third.slice(0, 7)}.**`,
    );
    const summaries = calls('PATCH', '/issues/comments/500');
    expect((summaries.at(-1)?.body as { body: string }).body).toContain(
      '1 fixed by the latest push',
    );
    expect(calls('POST', '/pulls/12/reviews')).toHaveLength(1);
    expect(calls('POST', '/issues/12/comments')).toHaveLength(1);
  });

  it('creates a new summary when someone deleted the old one', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    state.setSummaryComment({ repositoryId: 7, pullNumber: 12 }, 404);
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(calls('PATCH', '/issues/comments/404')).toHaveLength(1);
    expect(calls('POST', '/issues/12/comments')).toHaveLength(1);
    expect(state.summaryComment({ repositoryId: 7, pullNumber: 12 })).toBe(500);
  });

  const PR = { repositoryId: 7, pullNumber: 12 };
  const fp = (letter: string) => letter.repeat(64);
  /** A finding of the fake CLI's result, at src/app.ts line 1, with the given fields. */
  const made = (overrides: Record<string, unknown>) => {
    const [template] = findingOnApp().findings;
    const fingerprint = String(overrides.fingerprint);
    return {
      ...template,
      id: `dep-${fingerprint.slice(0, 16)}`,
      kind: 'dep_cve',
      status: 'new',
      tier: 'block',
      ...overrides,
    };
  };
  const dependency = (data: Record<string, unknown>, ruleId = 'CVE-2024-0001') => [
    { analyzer: 'sca@1', ruleId, data: { package: 'lodash', version: '4.17.15', ...data } },
  ];

  it('I2: an upgrade from version-1 rows posts nothing again, keeps the comment, and the ignore covers both manifests', async () => {
    // What a server on the old version stored: an ignore of one dependency finding, and an open
    // comment (900) on another, both under version-1 fingerprints.
    const [oldIgnored, oldOpen] = [fp('1'), fp('2')];
    state.ignore(7, oldIgnored, {
      author: 'maya',
      reason: 'false positive: tests only',
      pullNumber: 3,
      tier: 'block',
    });
    state.openFinding(PR, oldOpen, {
      commentId: 900,
      body: `<!-- kawal:finding:${oldOpen} -->\nold`,
    });
    // The new server reports version-2 findings: the ignored package in two lockfiles (the scan
    // marked both ignored through their legacyFingerprint), and the open one.
    const result = {
      ...findingOnApp(),
      findings: [
        made({
          fingerprint: fp('a'),
          status: 'ignored',
          tier: 'info',
          location: { file: 'app/package-lock.json', startLine: 4, endLine: 4 },
          evidence: dependency({ legacyFingerprint: oldIgnored }),
        }),
        made({
          fingerprint: fp('b'),
          status: 'ignored',
          tier: 'info',
          location: { file: 'tests/package-lock.json', startLine: 9, endLine: 9 },
          evidence: dependency({ legacyFingerprint: oldIgnored }),
        }),
        made({ fingerprint: fp('c'), evidence: dependency({ legacyFingerprint: oldOpen }) }),
      ],
    };
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, result) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);

    // The scan was handed the old ignore, which it honours through legacyFingerprint.
    const record = JSON.parse(await readFile(path.join(work, 'cli-record.json'), 'utf8')) as {
      ignored: string[];
    };
    expect(record.ignored).toContain(oldIgnored);
    // Nothing is posted again, and the open comment is not marked fixed.
    expect(calls('POST', '/pulls/12/reviews')).toHaveLength(0);
    expect(calls('PATCH', '/pulls/comments/900')).toHaveLength(0);
    // Each manifest has its own copy of the ignore.
    for (const manifest of [fp('a'), fp('b')]) {
      expect(state.ignoreOf(7, manifest)).toMatchObject({ author: 'maya', pullNumber: 3 });
    }
    // The comment is now the new finding's.
    expect([...state.openFindings(PR).keys()]).toEqual([fp('c')]);
    expect(state.openFindings(PR).get(fp('c'))?.commentId).toBe(900);

    // A second scan changes nothing.
    const again = await push('export const a = 5;\n');
    await deliver(at(again), 'd-2');
    await drainInbox(deps);
    expect(calls('POST', '/pulls/12/reviews')).toHaveLength(0);
    expect(calls('PATCH', '/pulls/comments/900')).toHaveLength(0);
    expect(state.openFindings(PR).get(fp('c'))?.commentId).toBe(900);
  });

  it('I3: a renamed file keeps its ignore, and its comment is not marked fixed', async () => {
    const before = fp('1');
    state.ignore(7, before, { author: 'maya', reason: "won't fix: accepted", pullNumber: 3 });
    state.openFinding(PR, fp('2'), {
      commentId: 900,
      body: `<!-- kawal:finding:${fp('2')} -->\nold`,
    });
    const result = {
      ...findingOnApp(),
      findings: [
        // Ignored at the old path, found again at the new one: the scan said where from.
        made({
          fingerprint: fp('a'),
          kind: 'secret',
          status: 'ignored',
          tier: 'info',
          evidence: [
            { analyzer: 't', data: { renamedFrom: { file: 'src/old.ts', fingerprint: before } } },
          ],
        }),
        // Had a comment at the old path; the base already had it, so it is baseline now.
        made({
          fingerprint: fp('b'),
          kind: 'secret',
          status: 'baseline',
          tier: 'warn',
          evidence: [
            { analyzer: 't', data: { renamedFrom: { file: 'src/old2.ts', fingerprint: fp('2') } } },
          ],
        }),
      ],
    };
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(0, result) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);

    expect(state.ignoreOf(7, fp('a'))).toMatchObject({ author: 'maya' });
    expect(calls('POST', '/pulls/12/reviews')).toHaveLength(0);
    // No "Fixed" on the old comment: it moved to the finding's new fingerprint and was closed quietly.
    expect(calls('PATCH', '/pulls/comments/900')).toHaveLength(0);
    expect(state.closedFinding(PR, fp('b'))?.commentId).toBe(900);
    expect(state.openFindings(PR).size).toBe(0);
  });

  it('I4: a finding that comes back reuses its comment instead of getting a second one', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(calls('POST', '/pulls/12/reviews')).toHaveLength(1);

    // Fixed: the comment is marked.
    const second = await push('export const a = 3;\n');
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(at(second), 'd-2');
    await drainInbox(deps);
    expect(calls('PATCH', '/pulls/comments/900')).toHaveLength(1);
    expect(threadMutations).toEqual(['resolve 900']);

    // It comes back: the same comment is restored, with no "Fixed" line, and its thread reopens.
    const third = await push('export const a = 4;\n');
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(at(third), 'd-3');
    await drainInbox(deps);
    expect(calls('POST', '/pulls/12/reviews')).toHaveLength(1);
    const restored = calls('PATCH', '/pulls/comments/900').at(-1)?.body as { body: string };
    expect(calls('PATCH', '/pulls/comments/900')).toHaveLength(2);
    expect(restored.body).not.toContain('Fixed in');
    expect(restored.body).toContain('**block · risk');
    expect(threadMutations).toEqual(['resolve 900', 'reopen 900']);
    const [reopened] = [...state.openFindings(PR).values()];
    expect(reopened?.commentId).toBe(900);
  });

  it('I5: a comment that speaks for several advisories lists the ones still open, and is marked only when all are gone', async () => {
    const both = {
      ...findingOnApp(),
      findings: [
        made({ fingerprint: fp('a'), evidence: dependency({}, 'CVE-2024-0001') }),
        made({ fingerprint: fp('b'), evidence: dependency({}, 'CVE-2024-0002') }),
      ],
    };
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, both) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const posted = (calls('POST', '/pulls/12/reviews')[0]?.body as { comments: { body: string }[] })
      .comments;
    expect(posted).toHaveLength(1);
    expect(posted[0]?.body).toContain('1 more advisory');
    const open = state.openFindings(PR);
    const owner = [...open].find(([, row]) => row.commentId === 900)?.[0] ?? '';
    const member = [...open].find(([, row]) => row.groupCommentId === 900)?.[0] ?? '';
    expect(owner).not.toBe('');
    expect(member).not.toBe('');

    // The commented advisory is fixed; the other is still open: the comment says so, and is not "Fixed".
    const second = await push('export const a = 3;\n');
    const left = both.findings.filter((f) => f.fingerprint === member);
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(4, { ...both, findings: left }) },
    };
    await deliver(at(second), 'd-2');
    await drainInbox(deps);
    const edited = calls('PATCH', '/pulls/comments/900');
    expect(edited).toHaveLength(1);
    const text = (edited[0]?.body as { body: string }).body;
    expect(text).toContain('Still open: 1 of 2 advisories');
    expect(text).not.toContain('Fixed in');
    expect(threadMutations).toEqual([]);
    expect(state.openFindings(PR).has(member)).toBe(true);

    // The last one is fixed: now the comment is marked, and its thread resolves.
    const third = await push('export const a = 4;\n');
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...both, findings: [] }) },
    };
    await deliver(at(third), 'd-3');
    await drainInbox(deps);
    const marked = calls('PATCH', '/pulls/comments/900');
    expect(marked).toHaveLength(2);
    expect((marked[1]?.body as { body: string }).body).toContain(
      `✅ **Fixed in ${third.slice(0, 7)}.**`,
    );
    expect(threadMutations).toEqual(['resolve 900']);
  });
});

describe('ADR-016: the AI review runs after the static result, only where it is turned on', () => {
  const diff = [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1 +1 @@',
    '-export const a = 1;',
    '+export const a = 2;',
  ].join('\n');
  const reviewInput = JSON.stringify(
    buildReviewInput({ diff, files: [{ path: 'src/app.ts', content: 'export const a = 2;\n' }] }),
  );
  const aiConfig: AiReviewConfig = {
    repositories: '*',
    apiKey: 'sk-test-not-a-real-key',
    baseUrl: 'https://provider.invalid/api/v1',
    model: 'anthropic/claude-haiku-5.5',
    price: { inputPerToken: 0.0000001, outputPerToken: 0.0000005 },
    maxReplyTokens: 4000,
    caps: { perPullRequestUsd: 0.1, perMonthUsd: 5 },
    lanes: ['security', 'logic'],
    timeoutMs: 1000,
  };
  const item = {
    file: 'src/app.ts',
    line: 1,
    quote: 'export const a = 2;',
    problem: 'The constant changed from 1 to 2 without updating its callers.',
  };
  const named = (name: string) =>
    apiCalls.filter(
      (c) =>
        c.method === 'POST' &&
        c.url.endsWith('/check-runs') &&
        (c.body as { name?: string }).name === name,
    );
  const recordOf = async () =>
    JSON.parse(await readFile(path.join(work, 'cli-record.json'), 'utf8')) as {
      args: string[];
      envKeys: string[];
    };

  it('FR-AI-01: is off by default: the CLI is not asked for the model input and there is no second check', async () => {
    deps = {
      ...deps,
      config: {
        ...deps.config,
        cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }, reviewInput),
      },
    };
    await deliver(event(), 'ai-off');
    await drainInbox(deps);
    expect((await recordOf()).args).not.toContain('--review-input');
    expect(named('Kawal AI review')).toHaveLength(0);
  });

  it('FR-AI-03: posts the static check first, then a neutral AI check, and edits the summary in place', async () => {
    const provider = createFakeProvider((request) =>
      request.prompt.includes('Mission: find security')
        ? fakeReply('[]')
        : fakeReply(JSON.stringify([item]), 0.004),
    );
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp(), reviewInput) },
      env: childEnv({ ...process.env, OPENROUTER_API_KEY: 'sk-leak' }),
      ai: { config: aiConfig, provider },
    };
    await deliver(event(), 'ai-on');
    await drainInbox(deps);

    const record = await recordOf();
    expect(record.args).toContain('--review-input');
    expect(record.envKeys).not.toContain('OPENROUTER_API_KEY');

    // The Kawal check is final before the AI check exists, and the AI never changes its verdict.
    const order = apiCalls
      .filter((c) => c.url.includes('/check-runs'))
      .map((c) => (c.body as { name?: string; conclusion?: string }).name ?? c.body);
    const kawalDone = apiCalls.findIndex(
      (c) => (c.body as { conclusion?: string } | undefined)?.conclusion === 'failure',
    );
    const aiCreated = apiCalls.findIndex(
      (c) => (c.body as { name?: string } | undefined)?.name === 'Kawal AI review',
    );
    expect(kawalDone).toBeGreaterThan(-1);
    expect(aiCreated).toBeGreaterThan(kawalDone);
    expect(order.filter((o) => typeof o === 'string')).toEqual(['Kawal', 'Kawal AI review']);

    const aiDone = checkUpdates().at(-1);
    expect(aiDone).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(aiDone?.output?.title).toBe('🤖 1 item to check (AI, [LLM])');
    expect(provider.requests).toHaveLength(2);

    // One summary, created with "in progress" and then edited with the AI part.
    const created = apiCalls.filter(
      (c) => c.method === 'POST' && c.url.endsWith('/issues/12/comments'),
    );
    expect(created).toHaveLength(1);
    expect((created[0]?.body as { body: string }).body).toContain('AI review in progress');
    const edits = apiCalls.filter(
      (c) => c.method === 'PATCH' && c.url.endsWith('/issues/comments/500'),
    );
    const last = (edits.at(-1)?.body as { body: string }).body;
    expect(last).toContain('Static analysis + AI review complete');
    expect(last).toContain('🤖 AI review [LLM]');
    // The model's item sits on the line of the static finding, so it is marked as confirmed by it.
    expect(last).toContain('🛡️🤖 **[static + LLM confirmed]** · logic · `src/app.ts:1`');
    // The headline keeps the AI count next to the static verdict, so a red or green verdict cannot hide it.
    expect(last).toContain('> [!CAUTION]');
    expect(last).toContain('❌ **1 blocking finding** from static analysis');
    expect(last).toContain('🤖 **1 item to check** from the AI review');
    expect(last).toContain('> [!NOTE]');
    expect(last).not.toContain('sk-test-not-a-real-key');
  });

  it('FR-AI-03: leaves the static result standing when the provider is down, and says so', async () => {
    const down = { ok: false, kind: 'unreachable', message: 'down' } as const;
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp(), reviewInput) },
      ai: { config: aiConfig, provider: createFakeProvider(() => down) },
    };
    await deliver(event(), 'ai-down');
    await drainInbox(deps);
    expect(
      apiCalls.some(
        (c) => (c.body as { conclusion?: string } | undefined)?.conclusion === 'failure',
      ),
    ).toBe(true);
    const edits = apiCalls.filter(
      (c) => c.method === 'PATCH' && c.url.endsWith('/issues/comments/500'),
    );
    expect((edits.at(-1)?.body as { body: string }).body).toContain(
      'AI review unavailable (the model provider could not be reached)',
    );
    expect(deps.state.summaryComment({ repositoryId: 7, pullNumber: 12 })).toBe(500);
  });
});

describe('FR-PR-09: /kawal commands on pull requests', () => {
  const comment = (body: string, user = 'maya', type = 'User') => ({
    action: 'created',
    installation: { id: 1 },
    repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
    issue: { number: 12, pull_request: { url: 'x' } },
    comment: { body, user: { login: user, type } },
  });
  const command = (body: string, id: string, user?: string, type?: string) =>
    deliver(comment(body, user, type), id, SECRET, 'issue_comment');
  const replies = () =>
    apiCalls
      .filter((c) => c.method === 'POST' && c.url.endsWith('/issues/12/comments'))
      .map((c) => (c.body as { body: string }).body)
      .filter((body) => !body.startsWith('<!-- kawal:summary'));
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;
  const findingId = () => `taint-${findingOnApp().findings[0]?.fingerprint.slice(0, 16) ?? ''}`;

  beforeEach(() => {
    prAuthorAssociation = 'MEMBER';
    prFromFork = false;
  });

  it('FR-PR-10: ignores a finding with a reason, re-checks, and marks its comment ignored', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(checkUpdates().at(-1)?.conclusion).toBe('failure');

    // The CLI now reports the finding as ignored (the CLI's own handling is tested in apps/cli).
    const ignoredResult = {
      ...findingOnApp(),
      findings: findingOnApp().findings.map((f) => ({ ...f, status: 'ignored', tier: 'info' })),
    };
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(0, ignoredResult) } };
    await command(`/kawal ignore ${findingId()} test fixture, not reachable`, 'c-1');
    await drainInbox(deps);

    expect(replies().at(-1)).toContain(`@maya ignored \`${findingId()}\` in this repository`);
    expect(state.ignoreHistory(7)).toMatchObject([
      { author: 'maya', reason: 'test fixture, not reachable', pullNumber: 12 },
    ]);
    const record = JSON.parse(await readFile(path.join(work, 'cli-record.json'), 'utf8')) as {
      ignored: string[];
    };
    expect(record.ignored).toEqual([findingOnApp().findings[0]?.fingerprint]);
    expect(checkUpdates().at(-1)?.conclusion).toBe('success');
    const edited = apiCalls.filter(
      (c) => c.method === 'PATCH' && c.url.endsWith('/pulls/comments/900'),
    );
    expect((edited.at(-1)?.body as { body: string }).body).toContain(
      '🙈 **Ignored by @maya:** test fixture, not reachable',
    );
  });

  it('FR-APP-12: refuses commands from users without write access', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const before = scans();
    await command(`/kawal ignore ${findingId()} looks fine to me`, 'c-1', 'reader');
    await command('/kawal rescan', 'c-2', 'reader');
    await drainInbox(deps);
    expect(replies()).toEqual([
      '@reader Kawal commands need write access to this repository.',
      '@reader Kawal commands need write access to this repository.',
    ]);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    expect(scans()).toBe(before);
  });

  it('does not let a pull request author ignore a blocking finding in it', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    await command(`/kawal ignore ${findingId()} trust me`, 'c-1', 'author1');
    await drainInbox(deps);
    expect(replies().at(-1)).toContain('someone else with write access has to ignore it');
    expect(state.ignoredFingerprints(7)).toEqual([]);
  });

  it('answers a bad command with the usage, and an unknown ID with where IDs are shown', async () => {
    await command('/kawal ignore not-an-id because', 'c-1');
    await command('/kawal ignore taint-0123456789abcdef because reasons', 'c-2');
    await command('/kawal frobnicate', 'c-3');
    await drainInbox(deps);
    const answers = replies();
    expect(answers[0]).toContain('is not a finding ID');
    expect(answers[1]).toContain("isn't a finding of this pull request's latest scan");
    expect(answers[2]).toContain('Unknown command');
  });

  it('ignores bots, comments that only mention a command, and comments on issues', async () => {
    await command('/kawal rescan', 'c-1', 'kawal[bot]', 'Bot');
    await command('Try running\n/kawal rescan', 'c-2');
    await deliver(
      { ...comment('/kawal rescan'), issue: { number: 12 } },
      'c-3',
      SECRET,
      'issue_comment',
    );
    await drainInbox(deps);
    expect(apiCalls).toEqual([]);
  });

  it('FR-APP-09: /kawal scan runs a waiting fork pull request', async () => {
    prAuthorAssociation = 'FIRST_TIME_CONTRIBUTOR';
    prFromFork = true;
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(event({ association: 'FIRST_TIME_CONTRIBUTOR', fork: true }), 'd-1');
    await drainInbox(deps);
    expect(scans()).toBe(0);
    await command('/kawal scan', 'c-1');
    await drainInbox(deps);
    expect(scans()).toBe(1);
    expect(checkUpdates().at(-1)).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  it('FR-APP-11: /kawal rescan analyzes the same head again', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    await command('/kawal rescan', 'c-1');
    await drainInbox(deps);
    expect(scans()).toBe(2);
  });

  describe('FR-APP-12: repeated scan commands and the 👀 acknowledgement', () => {
    const quiet = async () => {
      deps = {
        ...deps,
        config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
      };
      await deliver(event(), 'd-1'); // the push scan starts at 0 ms
      await drainInbox(deps);
    };

    it('runs one scan for three /kawal rescan comments queued behind a busy worker', async () => {
      await quiet();
      for (const [index, id] of ['c-1', 'c-2', 'c-3'].entries()) {
        clock = 10_000 + index; // when Kawal receives each comment
        await command('/kawal rescan', id);
      }
      clock = 20_000; // the worker gets to them now
      await drainInbox(deps);
      expect(scans()).toBe(2); // the push scan and one rescan
      expect(replies()).toEqual([]);
    });

    it('still runs a /kawal rescan received after the last scan started', async () => {
      await quiet();
      clock = 10_000;
      await command('/kawal rescan', 'c-1');
      clock = 20_000;
      await drainInbox(deps);
      clock = 30_000;
      await command('/kawal rescan', 'c-2');
      clock = 40_000;
      await drainInbox(deps);
      expect(scans()).toBe(3);
    });

    it('runs the waiting /kawal rescan when the scan before it failed', async () => {
      await quiet();
      deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(1, {}) } };
      clock = 10_000;
      await command('/kawal rescan', 'c-1');
      await command('/kawal rescan', 'c-2');
      clock = 20_000;
      await drainInbox(deps);
      expect(scans()).toBe(3); // the push scan, the rescan that failed, and the second try
    });

    it('answers 202 and queues the delivery though the reaction call never returns', async () => {
      const seen: string[] = [];
      const status = await deliver(
        comment('/kawal rescan'),
        'c-1',
        SECRET,
        'issue_comment',
        (eventName) => {
          seen.push(eventName);
          void new Promise<void>(() => undefined); // a reaction that hangs
        },
      );
      expect([status, seen]).toEqual([202, ['issue_comment']]);
      expect(state.next()?.id).toBe('c-1');
    });

    it('still queues and handles the delivery when the acknowledgement throws', async () => {
      await quiet();
      const status = await deliver(comment('/kawal rescan'), 'c-1', SECRET, 'issue_comment', () => {
        throw new Error('boom');
      });
      expect(status).toBe(202);
      clock = 20_000;
      await drainInbox(deps);
      expect(scans()).toBe(2);
    });
  });
});

describe("GitHub's own UI: the check's buttons", () => {
  const button = (action: string, extra: Record<string, unknown> = {}, user = 'maya') => ({
    action,
    installation: { id: 1 },
    repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
    sender: { login: user, type: 'User' },
    check_run: { name: 'Kawal', external_id: '12', app: { id: 1 }, pull_requests: [] },
    ...extra,
  });
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;
  const clean = () => fakeCli(0, { ...findingOnApp(), findings: [] });

  it('FR-APP-11: the Re-run button scans the pull request again, for users with write access', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await clean() } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const created = apiCalls.find((c) => c.method === 'POST' && c.url.endsWith('/check-runs'));
    expect(created?.body).toMatchObject({ external_id: '12' });

    await deliver(button('rerequested', {}, 'reader'), 'b-1', SECRET, 'check_run');
    await drainInbox(deps);
    expect(scans()).toBe(1);
    await deliver(button('rerequested'), 'b-2', SECRET, 'check_run');
    await drainInbox(deps);
    expect(scans()).toBe(2);
  });

  it('FR-APP-03: a Re-run that fails once is retried and ends on its own check with the real verdict', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await clean() } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const before = madeRuns.length;
    const completedBefore = checkUpdates().filter((u) => u.status === 'completed').length;

    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(1, {}) } };
    await deliver(button('rerequested'), 'b-1', SECRET, 'check_run');
    await drainInbox(deps);
    // The failed attempt leaves the new run open for the retry, not completed with an error.
    expect(madeRuns).toHaveLength(before + 1);
    expect(checkUpdates().filter((u) => u.status === 'completed')).toHaveLength(completedBefore);

    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    clock = 31_000;
    await drainInbox(deps);
    expect(madeRuns).toHaveLength(before + 1);
    const completed = checkUpdates().filter((u) => u.status === 'completed');
    expect(completed).toHaveLength(completedBefore + 1);
    expect(completed.at(-1)).toMatchObject({ conclusion: 'failure' });
    expect(state.unfinishedCheckRun(analysisKeyOf(7, 12, headSha, baseSha))).toBeUndefined();
  });

  it('ignores check runs of other apps', async () => {
    await deliver(
      button('rerequested', { check_run: { name: 'Kawal', external_id: '12', app: { id: 999 } } }),
      'b-1',
      SECRET,
      'check_run',
    );
    await drainInbox(deps);
    expect(apiCalls).toEqual([]);
  });

  it('FR-APP-09: a waiting fork pull request gets an "Approve scan" button that starts the scan', async () => {
    prAuthorAssociation = 'FIRST_TIME_CONTRIBUTOR';
    prFromFork = true;
    deps = { ...deps, config: { ...deps.config, cliPath: await clean() } };
    await deliver(event({ association: 'FIRST_TIME_CONTRIBUTOR', fork: true }), 'd-1');
    await drainInbox(deps);
    expect(checkUpdates().at(-1)).toMatchObject({
      conclusion: 'action_required',
      actions: [{ label: 'Approve scan', identifier: 'approve-scan' }],
    });
    expect(scans()).toBe(0);
    await deliver(
      button('requested_action', { requested_action: { identifier: 'approve-scan' } }),
      'b-1',
      SECRET,
      'check_run',
    );
    await drainInbox(deps);
    expect(scans()).toBe(1);
    prAuthorAssociation = 'MEMBER';
    prFromFork = false;
  });

  it('FR-APP-09: a base edit after an approved, failed scan leaves an action_required check, never a pass', async () => {
    prAuthorAssociation = 'FIRST_TIME_CONTRIBUTOR';
    prFromFork = true;
    try {
      deps = {
        ...deps,
        config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) },
      };
      const forked = event({ association: 'FIRST_TIME_CONTRIBUTOR', fork: true });
      await deliver(forked, 'd-1');
      await drainInbox(deps);
      const completed = () => checkUpdates().filter((u) => u.status === 'completed');
      expect(completed().at(-1)).toMatchObject({ conclusion: 'action_required' });
      await deliver(
        button('requested_action', { requested_action: { identifier: 'approve-scan' } }),
        'b-1',
        SECRET,
        'check_run',
      );
      await drainInbox(deps);
      expect(completed().at(-1)).toMatchObject({ conclusion: 'failure' });
      // The author switches the base branch away and back: a new delivery, not approved.
      await deliver(
        { ...forked, action: 'edited', changes: { base: { ref: { from: 'develop' } } } },
        'd-2',
      );
      await drainInbox(deps);
      expect(completed().at(-1)).toMatchObject({
        conclusion: 'action_required',
        output: { title: 'Waiting for a maintainer' },
      });
      // Only the newest check counts on GitHub: after the failure, nothing that passes was posted.
      const afterFailure = completed().slice(
        completed().findIndex((u) => u.conclusion === 'failure') + 1,
      );
      expect(afterFailure.length).toBeGreaterThan(0);
      expect(afterFailure.map((u) => u.conclusion)).not.toContain('neutral');
      expect(afterFailure.map((u) => u.conclusion)).not.toContain('success');
      expect(scans()).toBe(1);
    } finally {
      prAuthorAssociation = 'MEMBER';
      prFromFork = false;
    }
  });

  it('"Re-run all checks" finds the pull request from the head commit, also for forks', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await clean() } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    await deliver(
      {
        action: 'rerequested',
        installation: { id: 1 },
        repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
        sender: { login: 'maya', type: 'User' },
        check_suite: { head_sha: headSha, app: { id: 1 }, pull_requests: [] },
      },
      's-1',
      SECRET,
      'check_suite',
    );
    await drainInbox(deps);
    expect(scans()).toBe(2);
  });
});

describe("GitHub's own UI: conversations on Kawal's comments", () => {
  const thread = (action: string, user = 'maya') => ({
    action,
    installation: { id: 1 },
    repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
    sender: { login: user, type: 'User' },
    thread: { node_id: 'T900', comments: [{ id: 900 }] },
    pull_request: { number: 12 },
  });
  const replyTo = (body: string, user = 'maya', parent = 900) => ({
    action: 'created',
    installation: { id: 1 },
    repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
    sender: { login: user, type: 'User' },
    comment: { id: 2000, body, in_reply_to_id: parent, user: { login: user, type: 'User' } },
    pull_request: { number: 12 },
  });
  const threadReplies = () =>
    apiCalls
      .filter((c) => c.method === 'POST' && c.url.endsWith('/comments/900/replies'))
      .map((c) => (c.body as { body: string }).body);
  const ignoredResult = () => ({
    ...findingOnApp(),
    findings: findingOnApp().findings.map((f) => ({ ...f, status: 'ignored', tier: 'info' })),
  });

  /** Push 1: a new blocking finding gets comment 900. */
  async function blockingFinding(): Promise<void> {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
  }

  it('FR-PR-10: a "false positive: <reason>" reply ignores the finding and resolves its thread', async () => {
    await blockingFinding();
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(0, ignoredResult()) } };
    await deliver(
      replyTo('False positive: test data only'),
      'r-1',
      SECRET,
      'pull_request_review_comment',
    );
    await drainInbox(deps);
    expect(state.ignoreHistory(7)).toMatchObject([
      { author: 'maya', reason: 'false positive: test data only' },
    ]);
    expect(threadReplies()[0]).toContain(
      'Ignored in this repository: false positive: test data only',
    );
    expect(checkUpdates().at(-1)?.conclusion).toBe('success');
    expect(threadMutations).toEqual(['resolve 900']);
  });

  it('Unresolve undoes the ignore, restores the comment, and re-checks without a duplicate comment', async () => {
    await blockingFinding();
    const original = lastReview[0]?.body ?? '';
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(0, ignoredResult()) } };
    await deliver(
      replyTo("won't fix: internal tool"),
      'r-1',
      SECRET,
      'pull_request_review_comment',
    );
    await drainInbox(deps);

    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(thread('unresolved'), 't-1', SECRET, 'pull_request_review_thread');
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    const restored = apiCalls.filter(
      (c) => c.method === 'PATCH' && c.url.endsWith('/pulls/comments/900'),
    );
    expect((restored.at(-1)?.body as { body: string }).body).toBe(original);
    expect(checkUpdates().at(-1)?.conclusion).toBe('failure');
    expect(apiCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/reviews'))).toHaveLength(
      1,
    );
  });

  it('does not revoke an ignore made on another pull request when an old thread is unresolved', async () => {
    await blockingFinding();
    state.ignore(7, findingOnApp().findings[0]!.fingerprint, {
      author: 'maya',
      reason: 'false positive: elsewhere',
      pullNumber: 99,
    });
    await deliver(thread('unresolved'), 't-1', SECRET, 'pull_request_review_thread');
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toHaveLength(1);
  });

  it('logs a failure while handling a thread event instead of failing the delivery', async () => {
    await blockingFinding();
    const logs: string[] = [];
    deps = { ...deps, log: (line) => logs.push(line) };
    vi.spyOn(state, 'findingByComment').mockImplementation(() => {
      throw new Error('database is locked');
    });
    await deliver(thread('resolved', 'author1'), 't-1', SECRET, 'pull_request_review_thread');
    await drainInbox(deps);
    expect(logs.some((line) => line.includes('could not handle a review thread event'))).toBe(true);
  });

  it('reopens a blocking finding that someone resolved without fixing or ignoring it', async () => {
    await blockingFinding();
    await deliver(thread('resolved', 'author1'), 't-1', SECRET, 'pull_request_review_thread');
    await drainInbox(deps);
    expect(threadMutations).toEqual(['reopen 900']);
    expect(threadReplies()[0]).toContain('This finding still blocks');
  });

  it('leaves a resolved thread alone when its finding does not block', async () => {
    deps = {
      ...deps,
      config: {
        ...deps.config,
        cliPath: await fakeCli(0, {
          ...findingOnApp(),
          findings: findingOnApp().findings.map((f) => ({ ...f, tier: 'warn' })),
        }),
      },
    };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const before = apiCalls.length;
    await deliver(thread('resolved', 'author1'), 't-1', SECRET, 'pull_request_review_thread');
    await drainInbox(deps);
    expect(apiCalls.length).toBe(before);
  });

  it('a push reopens a blocking finding whose thread was resolved, and resolves fixed ones', async () => {
    await blockingFinding();
    threadResolved.set(900, true); // someone resolved it by hand, e.g. before an outage
    const clone = path.join(work, 'clone');
    await writeFile(path.join(clone, 'src', 'app.ts'), 'export const a = 5;\n');
    git(clone, 'commit', '-q', '-am', 'push');
    const second = git(clone, 'rev-parse', 'HEAD');
    liveHead = second;
    git(
      clone,
      'push',
      '-q',
      path.join(work, 'git', 'acme', 'shop.git'),
      `${second}:refs/heads/feature`,
    );
    const payload = event();
    await deliver(
      {
        ...payload,
        action: 'synchronize',
        pull_request: {
          ...payload.pull_request,
          head: { ...payload.pull_request.head, sha: second },
        },
      },
      'd-2',
    );
    await drainInbox(deps);
    expect(threadMutations).toEqual(['reopen 900']);
    expect(threadReplies()[0]).toContain('This finding still blocks');
  });

  it('answers "why?" with an explanation, and stays out of other replies', async () => {
    await blockingFinding();
    await deliver(
      replyTo('Why is this flagged?', 'reader'),
      'r-1',
      SECRET,
      'pull_request_review_comment',
    );
    await deliver(
      replyTo('thanks, will fix it tomorrow'),
      'r-2',
      SECRET,
      'pull_request_review_comment',
    );
    await deliver(
      replyTo('false positive: unrelated', 'maya', 4242),
      'r-3',
      SECRET,
      'pull_request_review_comment',
    );
    await drainInbox(deps);
    expect(threadReplies()).toHaveLength(1);
    expect(threadReplies()[0]).toContain('**Why Kawal flagged');
    expect(state.ignoredFingerprints(7)).toEqual([]);
  });

  it('refuses an ignore by reply from the author of a blocking finding, or without write access', async () => {
    await blockingFinding();
    await deliver(
      replyTo('false positive: trust me', 'author1'),
      'r-1',
      SECRET,
      'pull_request_review_comment',
    );
    await deliver(
      replyTo('false positive: looks fine', 'reader'),
      'r-2',
      SECRET,
      'pull_request_review_comment',
    );
    await drainInbox(deps);
    expect(threadReplies()[0]).toContain('someone else with write access has to ignore it');
    expect(threadReplies()[1]).toContain('needs write access');
    expect(state.ignoredFingerprints(7)).toEqual([]);
  });

  it('shows findings already on the base branch as annotations, without comments', async () => {
    const baseline = {
      ...findingOnApp(),
      findings: findingOnApp().findings.map((f) => ({ ...f, status: 'baseline', tier: 'warn' })),
    };
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(0, baseline) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const done = apiCalls
      .filter((c) => c.method === 'PATCH' && c.url.includes('/check-runs/'))
      .at(-1);
    expect((done?.body as { output: { annotations: unknown[] } }).output.annotations).toMatchObject(
      [{ path: 'src/app.ts', start_line: 1, annotation_level: 'warning' }],
    );
    expect(apiCalls.filter((c) => c.url.endsWith('/reviews'))).toEqual([]);
  });
});

describe("GitHub's own UI: checkboxes in Kawal's summary comment", () => {
  const summaryPosted = () =>
    (
      apiCalls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/12/comments'))?.body as {
        body: string;
      }
    ).body;
  /** The summary as GitHub sends it after someone ticked or unticked the finding's box. */
  const edited = (
    body: string,
    user = 'maya',
    type = 'User',
    /** The text before the edit; by default the same text with every box empty. */
    from: string | null = body.replace(/- \[x\] /g, '- [ ] '),
  ) => ({
    action: 'edited',
    ...(from === null ? {} : { changes: { body: { from } } }),
    installation: { id: 1 },
    repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
    issue: { number: 12, pull_request: { url: 'x' } },
    comment: { id: 500, body, user: { login: 'kawal[bot]', type: 'Bot' } },
    sender: { login: user, type },
  });
  const tick = (body: string) => body.replace(/- \[ \] (.*<!-- kawal:ignore:)/, '- [x] $1');
  beforeEach(() => {
    prOpen = true;
  });
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;
  const fingerprint = () => findingOnApp().findings[0]?.fingerprint ?? '';
  const withStatus = (status: string, tier: string) => ({
    ...findingOnApp(),
    findings: findingOnApp().findings.map((f) => ({ ...f, status, tier })),
  });

  async function scanWith(result: unknown, code: number): Promise<void> {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(code, result) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
  }

  it('ticking marks the finding as not a real problem and re-checks; unticking undoes it', async () => {
    await scanWith(findingOnApp(), 4);
    const summary = summaryPosted();
    expect(summary).toContain(`- [ ] 🔴 **block`);
    expect(summary).toContain(`<!-- kawal:ignore:${fingerprint()} -->`);

    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, withStatus('ignored', 'info')) },
    };
    await deliver(edited(tick(summary)), 'e-1', SECRET, 'issue_comment');
    await drainInbox(deps);
    expect(state.ignoreHistory(7)).toMatchObject([
      { author: 'maya', reason: "marked as not a real problem in Kawal's summary" },
    ]);
    expect(scans()).toBe(2);
    expect(checkUpdates().at(-1)?.conclusion).toBe('success');

    // Unticking (here: the summary as first posted, box empty) undoes it.
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(edited(summary, 'maya', 'User', tick(summary)), 'e-2', SECRET, 'issue_comment');
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    expect(scans()).toBe(3);
  });

  it('V2: a tick on a closed pull request is refused with a short reply, and the box goes back', async () => {
    await scanWith(findingOnApp(), 4);
    const summary = summaryPosted();
    prOpen = false;
    await deliver(edited(tick(summary)), 'e-1', SECRET, 'issue_comment');
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    expect(scans()).toBe(1);
    const patches = apiCalls.filter(
      (c) => c.method === 'PATCH' && c.url.endsWith('/issues/comments/500'),
    );
    expect((patches.at(-1)?.body as { body: string }).body).toBe(summary);
    const reply = apiCalls
      .filter((c) => c.method === 'POST' && c.url.endsWith('/issues/12/comments'))
      .at(-1);
    expect((reply?.body as { body: string }).body).toContain('this pull request is closed');
  });

  it('V3: applies nothing when GitHub did not say what the text was before', async () => {
    await scanWith(findingOnApp(), 4);
    await deliver(
      edited(tick(summaryPosted()), 'maya', 'User', null),
      'e-1',
      SECRET,
      'issue_comment',
    );
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    expect(scans()).toBe(1);
  });

  it('V3: applies only the boxes this edit changed, not every box that differs from the database', async () => {
    const one = findingOnApp();
    const first = one.findings[0]!;
    const second = {
      ...first,
      fingerprint: 'b'.repeat(64),
      id: `taint-${'b'.repeat(16)}`,
      location: { ...first.location, startLine: 2, endLine: 2 },
    };
    await scanWith({ ...one, findings: [first, second] }, 4);
    const summary = summaryPosted();
    const both = summary.replace(/- \[ \] /g, '- [x] ');
    // Before this edit the first box was already ticked (but Kawal's database doesn't know): the
    // person only ticked the second.
    const before = summary.replace('- [ ] ', '- [x] ');
    await deliver(edited(both, 'maya', 'User', before), 'e-1', SECRET, 'issue_comment');
    await drainInbox(deps);
    const ignored = state.ignoredFingerprints(7);
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).not.toBe(/kawal:ignore:([0-9a-f]{64})/.exec(summary)?.[1]);
  });

  it('V6: undoing a refused tick re-renders the summary Kawal last wrote, not the edited text', async () => {
    await scanWith(findingOnApp(), 4);
    const summary = summaryPosted();
    // The author's edit also carries something else; Kawal's own text goes back, not this.
    await deliver(
      edited(`${tick(summary)}\nsomething typed in`, 'author1'),
      'e-1',
      SECRET,
      'issue_comment',
    );
    await drainInbox(deps);
    const patches = apiCalls.filter(
      (c) => c.method === 'PATCH' && c.url.endsWith('/issues/comments/500'),
    );
    expect((patches.at(-1)?.body as { body: string }).body).toBe(summary);
  });

  it('closes the gap for findings already on the base branch, which have no thread', async () => {
    await scanWith(withStatus('baseline', 'block'), 4);
    expect(apiCalls.filter((c) => c.url.endsWith('/reviews'))).toEqual([]);
    await deliver(edited(tick(summaryPosted())), 'e-1', SECRET, 'issue_comment');
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([fingerprint()]);
  });

  it('puts the box back, and says why, for users without write access or the author of a blocking finding', async () => {
    await scanWith(findingOnApp(), 4);
    const summary = summaryPosted();
    for (const [user, id] of [
      ['reader', 'e-1'],
      ['author1', 'e-2'],
    ] as const) {
      await deliver(edited(tick(summary), user), id, SECRET, 'issue_comment');
    }
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    const restored = apiCalls.filter(
      (c) => c.method === 'PATCH' && c.url.endsWith('/issues/comments/500'),
    );
    expect(restored.map((c) => (c.body as { body: string }).body)).toEqual([summary, summary]);
    const answers = apiCalls
      .filter((c) => c.method === 'POST' && c.url.endsWith('/issues/12/comments'))
      .map((c) => (c.body as { body: string }).body)
      .slice(1);
    expect(answers[0]).toContain('@reader changing what Kawal ignores needs write access');
    expect(answers[1]).toContain('someone else with write access has to clear it');
    expect(scans()).toBe(1);
  });

  it("ignores Kawal's own edits, other comments, and boxes typed in for findings it didn't report", async () => {
    await scanWith(findingOnApp(), 4);
    const summary = summaryPosted();
    const before = apiCalls.length;
    await deliver(edited(tick(summary), 'kawal[bot]', 'Bot'), 'e-1', SECRET, 'issue_comment');
    await deliver(
      {
        ...edited(tick(summary)),
        comment: { id: 501, body: tick(summary), user: { login: 'maya', type: 'User' } },
      },
      'e-2',
      SECRET,
      'issue_comment',
    );
    await deliver(
      edited(`${summary}\n- [x] sneaky <!-- kawal:ignore:${'f'.repeat(64)} -->`),
      'e-3',
      SECRET,
      'issue_comment',
    );
    await drainInbox(deps);
    expect(apiCalls.length).toBe(before);
    expect(state.ignoredFingerprints(7)).toEqual([]);
  });
});

describe('hardening: late events, pushes during a scan, crashes, and retries', () => {
  const posts = (part: string) =>
    apiCalls.filter((c) => c.method === 'POST' && c.url.endsWith(part));
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;
  const key = () => analysisKeyOf(7, 12, headSha, baseSha);

  beforeEach(() => {
    headLookups = [];
    prOpen = true;
  });

  it('FR-APP-06: a check run GitHub cannot find yet, right after creating it, is retried', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    checkRunPatch404s = 1; // the "in progress" update lands before GitHub can see the new check
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(checkUpdates().at(-1)).toMatchObject({ status: 'completed', conclusion: 'failure' });
  });

  it('FR-APP-06: a check whose "in progress" update keeps failing is still completed, never left queued', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    checkRunPatch404s = 9; // every try of the "in progress" update fails, in all three attempts
    await deliver(event(), 'd-1');
    await drainThroughRetries();
    expect(checkUpdates().at(-1)).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(state.unfinishedCheckRun(key())).toBeUndefined();
  });

  it('skips an event for a commit that is no longer the head, without a check or comments', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    liveHead = 'f'.repeat(40); // a newer push already landed
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(posts('/check-runs')).toEqual([]);
    expect(posts('/reviews')).toEqual([]);
    expect(scans()).toBe(0);
  });

  it('completes the check but posts no comments when the head moves during the scan', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    headLookups = [headSha, 'f'.repeat(40)]; // at the start, then after the scan
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(checkUpdates().at(-1)).toMatchObject({ status: 'completed', conclusion: 'failure' });
    expect(posts('/reviews')).toEqual([]);
    expect(posts('/issues/12/comments')).toEqual([]);
    expect(state.openFindings({ repositoryId: 7, pullNumber: 12 }).size).toBe(0);
  });

  it('resumes after a crash with the same check run instead of leaving it in progress', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(event(), 'd-1');
    // The first run took the delivery, created check run 55, and stopped.
    state.next();
    state.claimAnalysis(key(), 'd-1');
    state.setAnalysisCheckRun(key(), 55);
    state.close();
    state = new ServiceState(path.join(work, 'kawal.db'), () => 0);
    deps = { ...deps, state };
    await drainInbox(deps);
    expect(posts('/check-runs')).toEqual([]);
    expect(
      apiCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/check-runs/55')).at(-1)?.body,
    ).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  it(`gives up after ${String(MAX_ATTEMPTS)} attempts and closes the check`, async () => {
    await deliver(event(), 'd-1');
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      state.next(); // each run took the delivery and stopped
      state.close();
      state = new ServiceState(path.join(work, 'kawal.db'), () => 0);
    }
    state.claimAnalysis(key(), 'd-1');
    state.setAnalysisCheckRun(key(), 55);
    deps = { ...deps, state };
    await drainInbox(deps);
    expect(scans()).toBe(0);
    const closed = apiCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/check-runs/55'));
    expect(closed.at(-1)?.body).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(JSON.stringify(closed.at(-1)?.body)).toContain('stopped retrying');
    expect(state.next()).toBeUndefined();
  });

  // B5: a command's rescan that a restart cut short must still end with a completed check.
  const ignoreComment = (id: string) => ({
    action: 'created',
    installation: { id: 1 },
    repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
    issue: { number: 12, pull_request: { url: 'x' } },
    comment: {
      body: `/kawal ignore ${id} test fixture, not reachable`,
      user: { login: 'maya', type: 'User' },
    },
  });
  const rescanKey = (deliveryId: string) => `7:12:${headSha}:${deliveryId}`;
  const crashDuringIgnore = async (runs: number) => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const finding = findingOnApp().findings[0];
    await deliver(ignoreComment(finding?.id ?? ''), 'c-1', SECRET, 'issue_comment');
    for (let run = 0; run < runs; run++) {
      state.next(); // the run took the command, applied the ignore, started the rescan, and stopped
      state.close();
      state = new ServiceState(path.join(work, 'kawal.db'), () => 0);
    }
    state.ignore(7, finding?.fingerprint ?? '', { author: 'maya', reason: 'x', pullNumber: 12 });
    state.claimAnalysis(rescanKey('c-1'), 'c-1');
    state.setAnalysisCheckRun(rescanKey('c-1'), 56);
    deps = { ...deps, state };
  };

  it('FR-APP-05: finishes a command rescan cut short by a restart, though the ignore was already applied', async () => {
    await crashDuringIgnore(1);
    await drainInbox(deps);
    const check = apiCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/check-runs/56'));
    expect(check.at(-1)?.body).toMatchObject({ status: 'completed' });
    expect(state.unfinishedAnalysesOf('c-1')).toEqual([]);
  });

  it('FR-APP-05: closes a resumed command rescan whose pull request moved on', async () => {
    await crashDuringIgnore(1);
    liveHead = 'f'.repeat(40);
    await drainInbox(deps);
    const check = apiCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/check-runs/56'));
    expect(check.at(-1)?.body).toMatchObject({ status: 'completed', conclusion: 'skipped' });
    expect(state.unfinishedAnalysesOf('c-1')).toEqual([]);
  });

  it('FR-APP-13: resumes nothing for an installation suspended since the restart', async () => {
    await crashDuringIgnore(1);
    state.setSuspended(1, true);
    const before = apiCalls.length;
    await drainInbox(deps);
    expect(apiCalls.slice(before)).toEqual([]);
  });

  it(`gives up on a command after ${String(MAX_ATTEMPTS)} attempts and closes its rescan's check`, async () => {
    await crashDuringIgnore(MAX_ATTEMPTS);
    await drainInbox(deps);
    const check = apiCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/check-runs/56'));
    expect(check.at(-1)?.body).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(JSON.stringify(check.at(-1)?.body)).toContain('stopped retrying');
    expect(state.unfinishedAnalysesOf('c-1')).toEqual([]);
  });

  it('scans a reopened pull request whose event arrived while it was closed', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    prOpen = false; // closed by the time Kawal looked
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(scans()).toBe(0);
    prOpen = true;
    await deliver({ ...event(), action: 'reopened' }, 'd-2');
    await drainInbox(deps);
    expect(scans()).toBe(1);
  });

  it('checks the pull request again when its target branch changes', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(event(), 'd-1');
    const payload = event();
    await deliver(
      {
        ...payload,
        action: 'edited',
        changes: { base: { ref: { from: 'develop' } } },
        pull_request: {
          ...payload.pull_request,
          base: { ...payload.pull_request.base, sha: headSha },
        },
      },
      'd-2',
    );
    await deliver({ ...payload, action: 'edited', changes: { title: { from: 'x' } } }, 'd-3');
    await drainInbox(deps);
    expect(scans()).toBe(2);
  });
});

describe('V5: one verdict per commit', () => {
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;

  it('a base edit is scanned again even when the new base is the same commit', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    await deliver(
      { ...event(), action: 'edited', changes: { base: { ref: { from: 'develop' } } } },
      'd-2',
    );
    await drainInbox(deps);
    expect(scans()).toBe(2);
  });

  it('completes the check with the stricter conclusion when another open pull request has this head', async () => {
    state.recordVerdict(7, headSha, 13, true);
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    const done = checkUpdates().at(-1);
    expect(done?.conclusion).toBe('failure');
    expect(done?.output?.summary).toContain('also open in #13');
  });
});

describe('hardening: repository size, and installations that are suspended or removed', () => {
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;
  const installation = (action: string, extra: Record<string, unknown> = {}) => ({
    action,
    installation: { id: 1 },
    sender: { login: 'maya', type: 'User' },
    ...extra,
  });

  beforeEach(() => {
    repoSizeKb = 100;
  });

  it('refuses to fetch a repository over the size limit, and says so on the check', async () => {
    repoSizeKb = 3 * 1024 * 1024; // 3 GB
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(scans()).toBe(0);
    const done = checkUpdates().at(-1);
    expect(done).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(done?.output?.summary).toContain(String.raw`REPO\_TOO\_LARGE`);
    expect(state.unfinishedCheckRun(analysisKeyOf(7, 12, headSha, baseSha))).toBeUndefined();
  });

  it('FR-APP-13: pauses a suspended installation and resumes it', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(installation('suspend'), 'i-1', SECRET, 'installation');
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(apiCalls).toEqual([]);
    await deliver(installation('unsuspend'), 'i-2', SECRET, 'installation');
    await deliver({ ...event(), action: 'reopened' }, 'd-2');
    await drainInbox(deps);
    expect(scans()).toBe(1);
  });

  it('FR-APP-13: deletes what Kawal kept about repositories the App is removed from', async () => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    state.ignore(7, 'f'.repeat(64), { author: 'maya', reason: 'test', pullNumber: 12 });
    const ref = { repositoryId: 7, pullNumber: 12 };
    expect(state.summaryComment(ref)).toBeDefined();

    await deliver(
      installation('removed', { repositories_removed: [{ id: 7 }] }),
      'i-1',
      SECRET,
      'installation_repositories',
    );
    await drainInbox(deps);
    expect(state.summaryComment(ref)).toBeUndefined();
    expect(state.openFindings(ref).size).toBe(0);
    expect(state.ignoreHistory(7)).toEqual([]);
  });

  it('H3: installation.deleted without a repository list deletes that installation repositories', async () => {
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    state.ignore(7, 'f'.repeat(64), { author: 'maya', reason: 'test', pullNumber: 12 });
    await deliver(installation('deleted'), 'i-1', SECRET, 'installation');
    await drainInbox(deps);
    expect(state.ignoreHistory(7)).toEqual([]);
    expect(state.recordedRepositories()).toEqual([]);
  });

  it('FR-APP-13: deletes the data of every repository when the App is uninstalled', async () => {
    state.ignore(7, 'f'.repeat(64), { author: 'maya', reason: 'test', pullNumber: 12 });
    state.ignore(8, 'f'.repeat(64), { author: 'maya', reason: 'test', pullNumber: 3 });
    await deliver(
      installation('deleted', { repositories: [{ id: 7 }, { id: 8 }] }),
      'i-1',
      SECRET,
      'installation',
    );
    await drainInbox(deps);
    expect([state.ignoreHistory(7), state.ignoreHistory(8)]).toEqual([[], []]);
  });
});

describe('PR-H: the sweep purges repositories that are no longer installed', () => {
  beforeEach(() => {
    installationSuspended = false;
    noRepositoriesListed = false;
    repositoryListingFails = false;
  });
  afterEach(() => {
    noRepositoriesListed = false;
    repositoryListingFails = false;
    fullRepositoryPages = false;
  });
  const ignoreOn = (id: number) =>
    state.ignore(id, 'f'.repeat(64), { author: 'maya', reason: 'test', pullNumber: 1 });

  it('H1: a scan records the repository', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(state.recordedRepositories()).toEqual([
      { repositoryId: 7, installationId: 1, owner: 'acme', name: 'shop' },
    ]);
  });

  it('H2: a complete sweep purges a repository no longer listed', async () => {
    state.recordRepository({ repositoryId: 99, installationId: 1, owner: 'acme', name: 'old' });
    ignoreOn(99);
    await reconcile(deps);
    expect(state.ignoreHistory(99)).toEqual([]);
    expect(state.recordedRepositories().map((r) => r.repositoryId)).toEqual([7]);
  });

  it('H2: a listing at the paging limit (maybe cut) purges nothing', async () => {
    state.recordRepository({ repositoryId: 5000, installationId: 1, owner: 'acme', name: 'old' });
    ignoreOn(5000);
    fullRepositoryPages = true; // 10 full pages: 1,000 repositories, maybe more on GitHub
    await reconcile(deps);
    expect(state.ignoreHistory(5000)).not.toEqual([]);
  });

  it('H2: a sweep with a listing error purges nothing', async () => {
    state.recordRepository({ repositoryId: 99, installationId: 1, owner: 'acme', name: 'old' });
    ignoreOn(99);
    repositoryListingFails = true;
    await reconcile(deps);
    expect(state.ignoreHistory(99)).not.toEqual([]);
  });

  it('H2: a repository of a suspended installation counts as seen', async () => {
    state.recordRepository({ repositoryId: 99, installationId: 1, owner: 'acme', name: 'old' });
    ignoreOn(99);
    installationSuspended = true;
    await reconcile(deps);
    expect(state.ignoreHistory(99)).not.toEqual([]);
  });

  it('H5: a repository seen under a new installation is purged and recorded again', async () => {
    state.recordRepository({ repositoryId: 7, installationId: 2, owner: 'acme', name: 'shop' });
    ignoreOn(7);
    await reconcile(deps);
    expect(state.ignoreHistory(7)).toEqual([]);
    expect(state.recordedRepositories()).toEqual([
      { repositoryId: 7, installationId: 1, owner: 'acme', name: 'shop' },
    ]);
  });
});

describe('FR-APP-04: pull requests changed while no webhook arrived', () => {
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;

  beforeEach(() => {
    installationSuspended = false;
    prDraft = false;
  });

  it('queues an open pull request whose head was never analyzed, once', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    expect(await reconcile(deps)).toEqual({ queued: 1, checked: 1 });
    expect(await reconcile(deps)).toEqual({ queued: 0, checked: 1 }); // already queued
    await drainInbox(deps);
    expect(scans()).toBe(1);
    expect(await reconcile(deps)).toEqual({ queued: 0, checked: 1 }); // now analyzed
    // The listing token reaches every repository of the installation, read-only.
    const listing = apiCalls.find((c) =>
      JSON.stringify(c.body ?? {}).includes('"pull_requests":"read"'),
    );
    expect(listing?.body).toEqual({ permissions: { pull_requests: 'read', metadata: 'read' } });
  });

  it('leaves alone pull requests analyzed from webhooks, drafts, and suspended installations', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect((await reconcile(deps)).queued).toBe(0);

    liveHead = 'e'.repeat(40); // a push nobody told Kawal about
    prDraft = true;
    expect((await reconcile(deps)).queued).toBe(0);
    prDraft = false;
    installationSuspended = true;
    expect(await reconcile(deps)).toEqual({ queued: 0, checked: 0 });
    installationSuspended = false;
    expect((await reconcile(deps)).queued).toBe(1);
  });
});

describe('FR-APP-15: only the pull requests of the authors named in KAWAL_AUTHORS are reviewed', () => {
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;
  const replies = () =>
    apiCalls
      .filter((c) => c.method === 'POST' && c.url.endsWith('/issues/12/comments'))
      .map((c) => (c.body as { body: string }).body);
  /** The server as an administrator set `KAWAL_AUTHORS`; the fake API says author1 opened pull request 12. */
  const reviewing = async (authors: string) => {
    deps = {
      ...deps,
      config: {
        ...deps.config,
        authors: loadAuthorScope({ KAWAL_AUTHORS: authors }),
        cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }),
      },
    };
  };
  const command = (body: string, id: string) =>
    deliver(
      {
        action: 'created',
        installation: { id: 1 },
        repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
        issue: { number: 12, pull_request: { url: 'x' } },
        comment: { body, user: { login: 'maya', type: 'User' } },
      },
      id,
      SECRET,
      'issue_comment',
    );

  beforeEach(() => {
    installationSuspended = false;
    prDraft = false;
    prAuthorAssociation = 'MEMBER';
    prFromFork = false;
  });

  it('scans a pull request by a listed author, whatever the case of the login', async () => {
    await reviewing('Alice, AUTHOR1');
    await deliver(event({ author: 'Author1' }), 'd-1');
    await drainInbox(deps);
    expect(scans()).toBe(1);
    expect(checkUpdates().at(-1)).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  it('reviews every author when KAWAL_AUTHORS is *', async () => {
    await reviewing('*');
    await deliver(event({ author: 'someone-new' }), 'd-1');
    await drainInbox(deps);
    expect(scans()).toBe(1);
  });

  it("leaves anyone else's pull request alone: no check, no comment, no scan, no analysis recorded", async () => {
    await reviewing('alice');
    await deliver(event({ author: 'author1' }), 'd-1');
    await deliver(event(), 'd-2'); // an event that names no author at all
    await drainInbox(deps);
    expect(apiCalls).toEqual([]);
    expect(state.analysisExists(analysisKeyOf(7, 12, headSha, baseSha))).toBe(false);
  });

  it('also refuses what others start: /kawal scan, /kawal rescan, and the catch-up sweep', async () => {
    await reviewing('alice');
    await command('/kawal scan', 'c-1');
    await command('/kawal rescan', 'c-2');
    await drainInbox(deps);
    expect(replies()).toEqual([
      "@maya Kawal isn't reviewing pull requests by author1 on this server.",
      "@maya Kawal isn't reviewing pull requests by author1 on this server.",
    ]);
    expect(scans()).toBe(0);
    expect(checkUpdates()).toEqual([]);
    // The sweep looks at the pull request but does not queue it, now or at the next sweep.
    expect(await reconcile(deps)).toEqual({ queued: 0, checked: 1 });
    expect(await reconcile(deps)).toEqual({ queued: 0, checked: 1 });
    await drainInbox(deps);
    expect(scans()).toBe(0);
  });

  it("queues a listed author's pull request in the catch-up sweep", async () => {
    await reviewing('author1');
    expect(await reconcile(deps)).toEqual({ queued: 1, checked: 1 });
    await drainInbox(deps);
    expect(scans()).toBe(1);
  });

  it("does not scan again from an earlier check's Re-run button once the author is not covered", async () => {
    await reviewing('*');
    await deliver(event({ author: 'author1' }), 'd-1'); // scanned while every author was covered
    await drainInbox(deps);
    expect(scans()).toBe(1);

    await reviewing('alice');
    await deliver(
      {
        action: 'rerequested',
        installation: { id: 1 },
        repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
        sender: { login: 'maya', type: 'User' },
        check_run: { name: 'Kawal', external_id: '12', app: { id: 1 }, pull_requests: [] },
      },
      'b-1',
      SECRET,
      'check_run',
    );
    await drainInbox(deps);
    expect(scans()).toBe(1);
  });
});

describe('PR-B: a check is never left stuck', () => {
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;
  const key = () => analysisKeyOf(7, 12, headSha, baseSha);
  const quiet = async () => {
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
  };
  const command = (body: string, id: string) =>
    deliver(
      {
        action: 'created',
        installation: { id: 1 },
        repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
        issue: { number: 12, pull_request: { url: 'x' } },
        comment: { body, user: { login: 'maya', type: 'User' } },
      },
      id,
      SECRET,
      'issue_comment',
    );

  beforeEach(() => {
    headLookups = [];
    prOpen = true;
    installationSuspended = false;
    prDraft = false;
    prAuthorAssociation = 'MEMBER';
    prFromFork = false;
  });

  it('L1: a token-mint failure leaves no claim, and the next sweep queues the head', async () => {
    await quiet();
    tokenFailures = 1;
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(state.analysisExists(key())).toBe(false);
    expect(await reconcile(deps)).toEqual({ queued: 1, checked: 1 });
    await drainInbox(deps); // the failed delivery waits for its backoff; the sweep's runs now
    expect(scans()).toBe(1);
    expect(checkUpdates().at(-1)).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  it('L1: the sweep takes a claim that never got a check once it is stale, not before', async () => {
    await quiet();
    state.accept('old', 'pull_request', '{}');
    state.next();
    state.finish('old', 'x');
    state.claimAnalysis(key(), 'old');
    expect(await reconcile(deps)).toEqual({ queued: 0, checked: 1 }); // a fresh claim is left alone
    clock = 16 * 60_000;
    expect(await reconcile(deps)).toEqual({ queued: 1, checked: 1 });
    await drainInbox(deps);
    expect(scans()).toBe(1);
  });

  it('L2/L4: an error path whose completion fails (401, then 404) still completes the check with a fresh token', async () => {
    for (const status of [401, 404]) {
      apiCalls.length = 0;
      state.close();
      clock = 0; // the retries below move it
      state = new ServiceState(path.join(work, `kawal-${String(status)}.db`), () => clock);
      deps = {
        ...deps,
        state,
        config: { ...deps.config, cliPath: await fakeCli(1, {}) },
      };
      completedPatchFailures = { status, count: status === 404 ? 3 : 1 };
      await deliver(event(), `d-${String(status)}`);
      await drainThroughRetries(); // the completion happens when Kawal gives up
      const done = checkUpdates().filter((u) => u.status === 'completed');
      expect(done.at(-1), `status ${String(status)}`).toMatchObject({ conclusion: 'neutral' });
      expect(state.unfinishedCheckRun(key())).toBeUndefined();
      // The completion used a token minted for it, after the one the scan started with.
      const mints = apiCalls.filter(
        (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('checks'),
      );
      expect(mints.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('L2: a stale unfinished check is completed at startup, not a live one', async () => {
    await quiet();
    state.accept('old', 'pull_request', '{}');
    state.next();
    state.finish('old', 'x');
    state.claimAnalysis(key(), 'old');
    state.setAnalysisCheckRun(key(), 55);
    await reconcile(deps);
    expect(apiCalls.filter((c) => c.method === 'PATCH')).toEqual([]); // not stale yet
    clock = 16 * 60_000;
    await reconcile(deps);
    const patch = apiCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/check-runs/55'));
    expect(patch.at(-1)?.body).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(JSON.stringify(patch.at(-1)?.body)).toContain('Kawal stopped before finishing');
    expect(state.unfinishedCheckRun(key())).toBeUndefined();
  });

  it('L5: one repository answering 403 does not stop the sweep', async () => {
    await quiet();
    brokenRepository = true;
    expect(await reconcile(deps)).toEqual({ queued: 1, checked: 1 });
  });

  it('L6: a missed unsuspend is repaired from what GitHub reports', async () => {
    await quiet();
    state.setSuspended(1, true); // the unsuspend event never arrived
    expect(await reconcile(deps)).toEqual({ queued: 1, checked: 1 });
    expect(state.isSuspended(1)).toBe(false);
    installationSuspended = true; // and a missed suspend
    await reconcile(deps);
    expect(state.isSuspended(1)).toBe(true);
  });

  it('L7: a resumed delivery whose author is now out of scope has its check completed', async () => {
    deps = {
      ...deps,
      config: { ...deps.config, authors: loadAuthorScope({ KAWAL_AUTHORS: 'alice' }) },
    };
    await deliver(event({ author: 'author1' }), 'd-1');
    state.next(); // the first run took it, created check run 55, and stopped
    state.claimAnalysis(key(), 'd-1');
    state.setAnalysisCheckRun(key(), 55);
    state.close();
    state = new ServiceState(path.join(work, 'kawal.db'), () => 0);
    deps = { ...deps, state };
    await drainInbox(deps);
    const patch = apiCalls.filter((c) => c.method === 'PATCH' && c.url.endsWith('/check-runs/55'));
    expect(patch.at(-1)?.body).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(JSON.stringify(patch.at(-1)?.body)).toContain('Not reviewed on this server');
    expect(state.unfinishedCheckRun(key())).toBeUndefined();
    expect(scans()).toBe(0);
  });

  it('B12: a rescan in the quiet period is not followed by a second scan of the same head', async () => {
    deps = {
      ...deps,
      config: {
        ...deps.config,
        quietSeconds: 120,
        cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }),
      },
    };
    await deliver(event(), 'd-1'); // the push, held for its quiet period
    await command('/kawal rescan', 'c-1');
    await drainInbox(deps);
    expect(scans()).toBe(1);
    clock = 130_000; // the push is quiet now
    await drainInbox(deps);
    expect(scans()).toBe(1);
    expect(state.next()).toBeUndefined();
  });

  it('B15: an error from the inbox or from finishing a delivery does not kill the worker loop', async () => {
    await quiet();
    const slept: number[] = [];
    deps = {
      ...deps,
      sleep: (ms) => {
        slept.push(ms);
        return Promise.resolve();
      },
    };
    await deliver(event(), 'd-1');
    const next = vi.spyOn(state, 'next').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    await expect(drainInbox(deps)).resolves.toBeUndefined();
    expect(slept.length).toBe(1);
    expect(scans()).toBe(0);
    next.mockRestore();
    vi.spyOn(state, 'finish').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    await expect(drainInbox(deps)).resolves.toBeUndefined();
    expect(slept.length).toBe(2);
    expect(scans()).toBe(1);
    expect(state.next()).toBeUndefined(); // finished on the second try
  });

  it(`a failed delivery is retried with a backoff, then given up after ${String(MAX_ATTEMPTS)} tries`, async () => {
    await quiet();
    tokenFailures = 100; // every token request fails
    await deliver(event(), 'd-1');
    const tokens = () => apiCalls.filter((c) => c.url.endsWith('/access_tokens')).length;
    await drainInbox(deps);
    expect(tokens()).toBe(1);
    await drainInbox(deps); // still inside the backoff
    expect(tokens()).toBe(1);
    clock = 31_000;
    await drainInbox(deps);
    expect(tokens()).toBe(2);
    clock = 100_000;
    await drainInbox(deps);
    expect(tokens()).toBe(3);
    clock = 400_000;
    await drainInbox(deps); // the next start gives up
    expect(tokens()).toBe(3);
    expect(state.next()).toBeUndefined();
  });

  it('does not retry a failed reply or command, which could answer twice', async () => {
    await quiet();
    tokenFailures = 100;
    await command('/kawal rescan', 'c-1');
    await drainInbox(deps);
    clock = 400_000;
    await drainInbox(deps);
    expect(apiCalls.filter((c) => c.url.endsWith('/access_tokens')).length).toBe(1);
  });
});

describe('ADR-013: a burst of pushes becomes one scan', () => {
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;
  /** Adds a commit to the PR branch on "GitHub": the new head. */
  function push(content: string): string {
    const clone = path.join(work, 'clone');
    writeFileSync(path.join(clone, 'src', 'app.ts'), content);
    git(clone, 'commit', '-q', '-am', 'push');
    const sha = git(clone, 'rev-parse', 'HEAD');
    git(
      clone,
      'push',
      '-q',
      path.join(work, 'git', 'acme', 'shop.git'),
      `${sha}:refs/heads/feature`,
    );
    liveHead = sha;
    return sha;
  }
  const at = (sha: string) => {
    const payload = event();
    return {
      ...payload,
      action: 'synchronize',
      pull_request: { ...payload.pull_request, head: { ...payload.pull_request.head, sha } },
    };
  };

  it('scans only the latest commit, once its pushes have settled', async () => {
    deps = {
      ...deps,
      config: {
        ...deps.config,
        quietSeconds: 120,
        cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }),
      },
    };
    await deliver(event(), 'd-1'); // the first push
    await drainInbox(deps);
    expect(scans()).toBe(0); // still waiting for more pushes

    clock = 60_000;
    await deliver(at(push('export const a = 3;\n')), 'd-2'); // a second push a minute later
    clock = 130_000; // the first is quiet now, but is no longer the head: skipped
    await drainInbox(deps);
    expect(scans()).toBe(0);
    expect(apiCalls.filter((c) => c.url.endsWith('/check-runs'))).toEqual([]);

    clock = 185_000; // the second has been quiet for two minutes
    await drainInbox(deps);
    expect(scans()).toBe(1);
    expect(checkUpdates().at(-1)).toMatchObject({ status: 'completed', conclusion: 'success' });
  });

  it('does not make commands and button clicks wait', async () => {
    deps = {
      ...deps,
      config: {
        ...deps.config,
        quietSeconds: 120,
        cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }),
      },
    };
    await deliver(
      {
        action: 'created',
        installation: { id: 1 },
        repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
        issue: { number: 12, pull_request: { url: 'x' } },
        comment: { id: 1, body: '/kawal rescan', user: { login: 'maya', type: 'User' } },
      },
      'c-1',
      SECRET,
      'issue_comment',
    );
    await drainInbox(deps);
    expect(scans()).toBe(1);
  });
});

describe('ADR-013: a VM only when the change needs one', () => {
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;

  /** A VM provider that records what it is asked, and answers every scan with a clean result. */
  function fakeVms(existingImage?: string) {
    const calls: string[] = [];
    const clean = JSON.stringify({
      ...(JSON.parse(readFileSync(EXAMPLE_RESULT, 'utf8')) as object),
      findings: [],
    });
    const provider: VmProvider = {
      create: (from) => {
        calls.push(`create ${from ?? 'plain'}`);
        const vm: DisposableVm = {
          exec: () =>
            Promise.resolve({
              exitCode: 0,
              stdout: 'kawal-vm-ready\nkawal-exit=0\n',
              stderr: '',
              timedOut: false,
            }),
          write: async (file, data) => {
            for await (const chunk of data()) {
              expect(chunk.length).toBeGreaterThan(0); // drained, as the real upload would
            }
            calls.push(`write ${file}`);
          },
          read: () => Promise.resolve(clean),
          checkpoint: () => Promise.resolve(),
          destroy: () => {
            calls.push('destroy');
            return Promise.resolve();
          },
        };
        return Promise.resolve(vm);
      },
      checkpoints: () =>
        Promise.resolve(existingImage === undefined ? [] : [{ id: 'c1', name: existingImage }]),
      deleteCheckpoint: () => Promise.resolve(),
    };
    return { provider, calls };
  }

  /** The pull request now changes only the given files (a new branch from the base commit). */
  function onlyChange(entries: Record<string, string>): void {
    const clone = path.join(work, 'clone');
    git(
      clone,
      'checkout',
      '-q',
      '-b',
      `only-${String(Object.keys(entries).length)}-${String(Date.now())}`,
      baseSha,
    );
    for (const [name, content] of Object.entries(entries)) {
      mkdirSync(path.dirname(path.join(clone, name)), { recursive: true });
      writeFileSync(path.join(clone, name), content);
    }
    git(clone, 'add', '-A');
    git(clone, 'commit', '-q', '-m', 'only');
    const sha = git(clone, 'rev-parse', 'HEAD');
    git(
      clone,
      'push',
      '-q',
      path.join(work, 'git', 'acme', 'shop.git'),
      `${sha}:refs/heads/feature`,
      '--force',
    );
    headSha = sha;
    liveHead = sha;
  }

  const withVms = (vms: VmProvider, config: Partial<ServerConfig> = {}) => {
    deps = {
      ...deps,
      vms,
      config: { ...deps.config, cliPath: REAL_CLI, sandbox: 'railway', ...config },
    };
  };
  /** Kawal's VM image already exists, so no test tars the whole development workspace. */
  async function readyImage(): Promise<string> {
    const { inputs, cleanup } = await vmImageInputs({
      cliPath: REAL_CLI,
      advisoriesDir: deps.config.advisoriesDir,
      env: deps.env,
    });
    await cleanup();
    return vmImageName(inputs);
  }
  const notes = () => checkUpdates().at(-1)?.output?.summary ?? '';

  it('uses no VM when only dependency files changed, and says why the tools were skipped', async () => {
    const { provider, calls } = fakeVms();
    withVms(provider);
    onlyChange({
      'package.json': '{ "name": "demo", "dependencies": { "lodash": "4.17.15" } }\n',
      'package-lock.json': '{}\n',
    });
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(calls).toEqual([]);
    expect(scans()).toBe(1);
    expect(checkUpdates().at(-1)).toMatchObject({ status: 'completed', conclusion: 'success' });
    expect(notes()).toContain('secrets not checked: only dependency files changed');
  }, 60_000);

  it('boots a VM for a change that touches code, and also for text such as Markdown', async () => {
    const { provider, calls } = fakeVms(await readyImage());
    withVms(provider);
    onlyChange({ 'src/app.ts': 'export const a = 7;\n' });
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(calls.filter((c) => c.startsWith('create'))).toEqual([
      expect.stringMatching(/^create kawal-/),
    ]);
    expect(calls.at(-1)).toBe('destroy');
    expect(checkUpdates().at(-1)).toMatchObject({ conclusion: 'success' });

    const docs = fakeVms(await readyImage());
    withVms(docs.provider);
    onlyChange({ 'docs/guide.md': '# guide\n' });
    await deliver({ ...event(), action: 'synchronize' }, 'd-2');
    await drainInbox(deps);
    expect(docs.calls.some((c) => c.startsWith('create'))).toBe(true);
  }, 120_000);

  it('KAWAL_VM_ALWAYS=1 uses a VM even for dependency files', async () => {
    const { provider, calls } = fakeVms(await readyImage());
    withVms(provider, { vmAlways: true });
    onlyChange({ 'package.json': '{ "name": "demo" }\n' });
    await deliver(event(), 'd-1');
    await drainInbox(deps);
    expect(calls.some((c) => c.startsWith('create'))).toBe(true);
  }, 120_000);
});

describe('FR-PR-10: everyone who contributed to a pull request is kept from clearing its blockers', () => {
  const where = {
    installation: { id: 1 },
    repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
  };
  const comment = (body: string, user: string) => ({
    action: 'created',
    ...where,
    issue: { number: 12, pull_request: { url: 'x' } },
    comment: { body, user: { login: user, type: 'User' } },
  });
  const replyTo = (body: string, user: string) => ({
    action: 'created',
    ...where,
    sender: { login: user, type: 'User' },
    comment: { id: 2000, body, in_reply_to_id: 900, user: { login: user, type: 'User' } },
    pull_request: { number: 12 },
  });
  const tickBy = (body: string, user: string) => ({
    action: 'edited',
    changes: { body: { from: body } },
    ...where,
    issue: { number: 12, pull_request: { url: 'x' } },
    comment: {
      id: 500,
      body: body.replace(/- \[ \] (.*<!-- kawal:ignore:)/, '- [x] $1'),
      user: { login: 'kawal[bot]', type: 'Bot' },
    },
    sender: { login: user, type: 'User' },
  });
  const findingId = () => `taint-${findingOnApp().findings[0]?.fingerprint.slice(0, 16) ?? ''}`;
  const texts = () =>
    apiCalls
      .filter(
        (c) =>
          c.method === 'POST' &&
          (c.url.endsWith('/issues/12/comments') || c.url.endsWith('/comments/900/replies')),
      )
      .map((c) => (c.body as { body: string }).body);
  const summary = () => texts().find((body) => body.startsWith('<!-- kawal:summary')) ?? '';
  const commit = (author: string | null, committer: string | null) => ({
    author: author === null ? {} : { login: author },
    committer: committer === null ? {} : { login: committer },
  });

  /** A bot opened pull request 12 (the fake API names author1 as its opener); `maya` and others may write. */
  async function blocked(): Promise<void> {
    roles.pusher = 'write';
    roles.coauthor = 'write';
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(4, findingOnApp()) } };
    // Even a push that waits or is skipped is recorded: a draft is never scanned.
    await deliver({ ...event(), action: 'synchronize', sender: { login: 'Pusher' } }, 'd-0');
    await deliver({ ...event(), sender: { login: 'author1' } }, 'd-1');
    await drainInbox(deps);
  }
  afterEach(() => {
    delete roles.pusher;
    delete roles.coauthor;
  });

  it('refuses a writer who pushed onto the pull request, on all three paths, and one who only wrote a commit', async () => {
    await blocked();
    prCommits = [commit('CoAuthor', 'web-flow'), commit(null, null)];
    await deliver(
      comment(`/kawal ignore ${findingId()} fine`, 'pusher'),
      'c-1',
      SECRET,
      'issue_comment',
    );
    await deliver(
      comment(`/kawal ignore ${findingId()} fine`, 'coauthor'),
      'c-2',
      SECRET,
      'issue_comment',
    );
    await deliver(
      replyTo('false positive: fine', 'pusher'),
      'r-1',
      SECRET,
      'pull_request_review_comment',
    );
    await deliver(
      replyTo('false positive: fine', 'coauthor'),
      'r-2',
      SECRET,
      'pull_request_review_comment',
    );
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    const said = texts();
    expect(said.filter((t) => t.includes('you contributed to this pull request'))).toHaveLength(4);
  });

  it('refuses a ticked box from a contributor and puts it back', async () => {
    await blocked();
    const posted = summary();
    expect(posted).toContain('<!-- kawal:ignore:');
    await deliver(tickBy(posted, 'pusher'), 'e-1', SECRET, 'issue_comment');
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    expect(texts().at(-1)).toContain('you contributed to this pull request');
  });

  it('allows a writer who neither opened, pushed nor wrote a commit', async () => {
    await blocked();
    prCommits = [commit('coauthor', 'web-flow')];
    deps = {
      ...deps,
      config: { ...deps.config, cliPath: await fakeCli(0, { ...findingOnApp(), findings: [] }) },
    };
    await deliver(
      comment(`/kawal ignore ${findingId()} fine`, 'maya'),
      'c-1',
      SECRET,
      'issue_comment',
    );
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([findingOnApp().findings[0]?.fingerprint]);
  });

  it('a GitHub error while listing commits fails the command; it is not read as "no contributors"', async () => {
    await blocked();
    commitsFail = true;
    await deliver(
      comment(`/kawal ignore ${findingId()} fine`, 'maya'),
      'c-1',
      SECRET,
      'issue_comment',
    );
    await drainInbox(deps);
    expect(state.ignoredFingerprints(7)).toEqual([]);
  });

  it("at scan time a pusher's or commit author's earlier ignore does not clear the blocker, a stranger's does", async () => {
    await blocked();
    const fingerprint = findingOnApp().findings[0]?.fingerprint ?? '';
    prCommits = [commit('coauthor', null)];
    const scanWithIgnoreBy = async (author: string, id: string) => {
      state.ignore(7, fingerprint, {
        author,
        reason: 'earlier, elsewhere',
        pullNumber: 3,
        tier: 'warn',
      });
      await deliver(comment('/kawal rescan', 'maya'), id, SECRET, 'issue_comment');
      await drainInbox(deps);
      const record = JSON.parse(await readFile(path.join(work, 'cli-record.json'), 'utf8')) as {
        ignored: string[];
      };
      state.unignore(7, fingerprint, 'test');
      return record.ignored;
    };
    expect(await scanWithIgnoreBy('Pusher', 's-1')).toEqual([]);
    expect(await scanWithIgnoreBy('COAUTHOR', 's-2')).toEqual([]);
    expect(await scanWithIgnoreBy('maya', 's-3')).toEqual([fingerprint]);
  });
});

describe('FR-PR-10: an ignore change re-checks the other pull requests that hold the finding', () => {
  const where = {
    installation: { id: 1 },
    repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
  };
  const comment = (body: string, user = 'maya') => ({
    action: 'created',
    ...where,
    issue: { number: 12, pull_request: { url: 'x' } },
    comment: { body, user: { login: user, type: 'User' } },
  });
  const command = (body: string, id: string) => deliver(comment(body), id, SECRET, 'issue_comment');
  const fingerprint = () => findingOnApp().findings[0]?.fingerprint ?? '';
  const findingId = () => `taint-${fingerprint().slice(0, 16)}`;
  const asIgnored = () => ({
    ...findingOnApp(),
    findings: findingOnApp().findings.map((f) => ({ ...f, status: 'ignored', tier: 'info' })),
  });
  const replies = () =>
    apiCalls
      .filter((c) => c.method === 'POST' && c.url.endsWith('/issues/12/comments'))
      .map((c) => (c.body as { body: string }).body)
      .filter((body) => !body.startsWith('<!-- kawal:summary'));
  const scans = () =>
    apiCalls.filter(
      (c) => c.url.endsWith('/access_tokens') && JSON.stringify(c.body).includes('contents'),
    ).length;
  const useCli = async (code: number, result: unknown) => {
    deps = { ...deps, config: { ...deps.config, cliPath: await fakeCli(code, result) } };
  };
  /** The conclusion of the newest completed update of one pull request's check. */
  const conclusionOf = (pull: number) => {
    const ids = madeRuns.filter((r) => r.external_id === String(pull)).map((r) => r.id);
    const done = apiCalls.filter(
      (c) =>
        c.method === 'PATCH' &&
        ids.some((id) => c.url.endsWith(`/check-runs/${String(id)}`)) &&
        (c.body as { status?: string }).status === 'completed',
    );
    return (done.at(-1)?.body as { conclusion?: string } | undefined)?.conclusion;
  };
  /** A commit other than the first head, so pull request 7 has a head of its own. */
  const newHead = (name: string) => {
    const clone = path.join(work, 'clone');
    writeFileSync(path.join(clone, 'src', 'app.ts'), `export const a = '${name}';\n`);
    git(clone, 'commit', '-q', '-am', name);
    const sha = git(clone, 'rev-parse', 'HEAD');
    git(
      clone,
      'push',
      '-q',
      path.join(work, 'git', 'acme', 'shop.git'),
      `${sha}:refs/heads/${name}`,
    );
    return sha;
  };
  const pullEvent = (number: number, head: string) => {
    const base = event();
    return {
      ...base,
      pull_request: { ...base.pull_request, number, head: { sha: head, repo: { id: 7 } } },
    };
  };
  /** Pull requests 12 and 7 are both scanned with the blocking finding and so both failed. */
  async function bothBlocked(head7 = newHead('seven')): Promise<string> {
    otherPulls = [{ number: 7, open: true, headSha: head7 }];
    await useCli(4, findingOnApp());
    await deliver(event(), 'd-12');
    await deliver(pullEvent(7, head7), 'd-7');
    await drainInbox(deps);
    expect([conclusionOf(12), conclusionOf(7)]).toEqual(['failure', 'failure']);
    return head7;
  }

  it('an ignore on #12 queues a re-check of #7, whose check turns to success', async () => {
    await bothBlocked();
    await useCli(0, asIgnored());
    await command(`/kawal ignore ${findingId()} test data only`, 'c-1');
    await drainInbox(deps);
    expect(replies().at(-1)).toContain('Also re-checking #7.');
    expect(conclusionOf(12)).toBe('success');
    expect(conclusionOf(7)).toBe('success');
  });

  it('an un-ignore on #12 queues a re-check of #7, whose check turns to failure', async () => {
    const head7 = newHead('seven');
    otherPulls = [{ number: 7, open: true, headSha: head7 }];
    state.ignore(7, fingerprint(), {
      author: 'maya',
      reason: 'test',
      pullNumber: 12,
      tier: 'warn',
    });
    await useCli(0, asIgnored());
    await deliver(event(), 'd-12');
    await deliver(pullEvent(7, head7), 'd-7');
    await drainInbox(deps);
    expect([conclusionOf(12), conclusionOf(7)]).toEqual(['success', 'success']);
    await useCli(4, findingOnApp());
    await command(`/kawal unignore ${findingId()}`, 'c-1');
    await drainInbox(deps);
    expect(replies().at(-1)).toContain('Also re-checking #7.');
    expect(conclusionOf(7)).toBe('failure');
    expect(conclusionOf(12)).toBe('failure');
  });

  it('does not queue a pull request whose head moved since its last scan', async () => {
    await bothBlocked();
    otherPulls = [{ number: 7, open: true, headSha: newHead('seven-b') }];
    await useCli(0, asIgnored());
    const before = scans();
    await command(`/kawal ignore ${findingId()} test data only`, 'c-1');
    await drainInbox(deps);
    expect(replies().at(-1)).not.toContain('re-checking');
    expect(scans()).toBe(before + 1); // only #12 itself
    expect(conclusionOf(7)).toBe('failure');
  });

  it('does not queue a closed pull request, a draft, or an author outside KAWAL_AUTHORS', async () => {
    const head7 = await bothBlocked();
    await useCli(0, asIgnored());
    const before = scans();
    otherPulls = [{ number: 7, open: false, headSha: head7 }];
    await command(`/kawal ignore ${findingId()} test data only`, 'c-1');
    await drainInbox(deps);
    expect(replies().at(-1)).not.toContain('re-checking');
    expect(scans()).toBe(before + 1);

    state.unignore(7, fingerprint(), 'test');
    otherPulls = [{ number: 7, open: true, headSha: head7, draft: true }];
    await command(`/kawal ignore ${findingId()} again`, 'c-2');
    await drainInbox(deps);
    expect(replies().at(-1)).not.toContain('re-checking');

    state.unignore(7, fingerprint(), 'test');
    otherPulls = [{ number: 7, open: true, headSha: head7, author: 'stranger' }];
    deps = { ...deps, config: { ...deps.config, authors: new Set(['author1']) } };
    await command(`/kawal ignore ${findingId()} third time`, 'c-3');
    await drainInbox(deps);
    expect(replies().at(-1)).not.toContain('re-checking');
    expect(conclusionOf(7)).toBe('failure');
  });

  it('skips a queued re-check when the head moved before the worker got to it', async () => {
    const head7 = await bothBlocked();
    const before = scans();
    state.accept(
      'recheck-7-7-manual',
      'kawal_recheck',
      JSON.stringify({ ...where, pull_number: 7, head_sha: head7 }),
    );
    otherPulls = [{ number: 7, open: true, headSha: newHead('seven-c') }];
    await drainInbox(deps);
    expect(scans()).toBe(before);
  });

  it('queues at most 20 other pull requests, the lowest numbers first, and says how many were left', async () => {
    const head = newHead('many');
    otherPulls = Array.from({ length: 22 }, (_, i) => ({
      number: 101 + i,
      open: true,
      headSha: head,
    }));
    for (const p of otherPulls) {
      state.setScanFindings(
        { repositoryId: 7, pullNumber: p.number },
        [{ id: findingId(), fingerprint: fingerprint(), tier: 'block' }],
        head,
      );
    }
    await useCli(4, findingOnApp());
    await deliver(event(), 'd-12');
    await drainInbox(deps);
    await useCli(0, asIgnored());
    await command(`/kawal ignore ${findingId()} test data only`, 'c-1');
    await drainInbox(deps);
    const answer = replies().at(-1) ?? '';
    expect(answer).toContain('#101');
    expect(answer).toContain('#120');
    expect(answer).not.toContain('#121');
    expect(answer).toContain('2 more pull requests were not re-checked');
    const scanned = madeRuns.map((r) => Number(r.external_id)).filter((n) => n > 100);
    expect(scanned.toSorted((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => 101 + i),
    );
  });

  it('a redelivered command, or the same ignore change handled twice, queues nothing twice', async () => {
    await bothBlocked();
    await useCli(0, asIgnored());
    expect(await command(`/kawal ignore ${findingId()} test data only`, 'c-1')).toBe(202);
    expect(await command(`/kawal ignore ${findingId()} test data only`, 'c-1')).toBe(200);
    await drainInbox(deps);
    const scansAfter = scans();
    const input = {
      installationId: 1,
      repository: { id: 7, owner: 'acme', name: 'shop' },
      fingerprints: [fingerprint()],
      exceptPull: 12,
      deliveryId: 'c-1',
    };
    const { queueRechecks } = await import('../src/recheck.ts');
    expect((await queueRechecks(deps, input)).pulls).toEqual([]);
    await drainInbox(deps);
    expect(scans()).toBe(scansAfter);
  });

  it('the webhook server refuses the re-check event name and delivery IDs from the network', async () => {
    const payload = { ...where, pull_number: 7, head_sha: headSha };
    expect(await deliver(payload, 'x-1', SECRET, 'kawal_recheck')).toBe(400);
    expect(await deliver(event(), 'recheck-7-7-forged', SECRET, 'pull_request')).toBe(400);
    expect(state.next()).toBeUndefined();
  });
});
