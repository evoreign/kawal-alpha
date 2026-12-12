import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dismissKey } from '@kawal/decision';
import { ServiceState } from '@kawal/state';

import { handleCommand, parseCommand } from './commands.ts';
import type { IssueCommentEvent } from './github-ui.ts';
import type { WorkerDeps } from './pull-request.ts';

const rescans = vi.hoisted(() => ({ count: 0 }));
vi.mock('./actions.ts', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  rescan: () => {
    rescans.count += 1;
    return Promise.resolve(true);
  },
}));

const KEY = dismissKey('src/pay.ts', 'const fee = order.total / 1000;');
const ref = { repositoryId: 7, pullNumber: 12 };

let dir: string;
let state: ServiceState;
let said: string[];
let now: number;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-dismiss-'));
  now = 1_000;
  state = new ServiceState(path.join(dir, 'kawal.db'), () => now);
  said = [];
  rescans.count = 0;
});
afterEach(async () => {
  state.close();
  await rm(dir, { recursive: true, force: true });
});

function depsFor(role: string, author: string): WorkerDeps {
  return {
    state,
    log: () => undefined,
    config: { authors: '*' },
    github: {
      installationToken: () => Promise.resolve({ token: 't' }),
      repositoryRole: () => Promise.resolve(role),
      pullRequest: () =>
        Promise.resolve({
          open: true,
          author,
          headSha: 'a'.repeat(40),
          baseSha: 'b'.repeat(40),
          number: 12,
        }),
      createIssueComment: (_t: string, _r: unknown, _n: number, body: string) => {
        said.push(body);
        return Promise.resolve();
      },
    },
  } as unknown as WorkerDeps;
}

const event = (user: string): IssueCommentEvent => ({
  action: 'created',
  installation: { id: 1 },
  repository: { id: 7, name: 'shop', owner: { login: 'acme' } },
  issue: { number: 12, pull_request: {} },
  comment: { body: '', user: { login: user, type: 'User' } },
});

async function run(body: string, role: string, user = 'maya', author = 'author1') {
  const command = parseCommand(body);
  if (command === undefined) {
    throw new Error('not a command');
  }
  await handleCommand(depsFor(role, author), event(user), command, 'd-1');
}

describe('FR-AI-13: the key an AI item is dismissed by', () => {
  it('ignores line shifts and whitespace, and changes when the quoted code changes', () => {
    expect(dismissKey('a.ts', 'const x = 1;')).toBe(dismissKey('a.ts', '  const   x =\t1; '));
    expect(dismissKey('a.ts', 'const x = 1;')).not.toBe(dismissKey('a.ts', 'const x = 2;'));
    expect(dismissKey('a.ts', 'const x = 1;')).not.toBe(dismissKey('b.ts', 'const x = 1;'));
    expect(KEY).toMatch(/^ai-[0-9a-f]{16}$/u);
  });

  it('parses dismiss with an optional reason, and rejects a bad ID', () => {
    expect(parseCommand(`/kawal dismiss ${KEY}`)).toEqual({
      name: 'dismiss',
      id: KEY,
      reason: 'dismissed',
    });
    expect(parseCommand(`/kawal dismiss ${KEY} not a real bug`)).toMatchObject({
      reason: 'not a real bug',
    });
    expect(parseCommand(`/kawal undismiss ${KEY}`)).toEqual({ name: 'undismiss', id: KEY });
    expect(parseCommand('/kawal dismiss dep-0123456789abcdef')).toMatchObject({ name: 'invalid' });
  });
});

describe('FR-AI-13: /kawal dismiss and /kawal undismiss', () => {
  beforeEach(() => {
    state.setAiItemKeys(ref, [KEY]);
  });

  it('dismisses an item of the latest AI review, re-checks, and undismisses it', async () => {
    await run(`/kawal dismiss ${KEY} fee is intended`, 'write');
    expect(state.aiDismissedKeys(7)).toEqual(new Set([KEY]));
    expect(said.at(-1)).toContain(`dismissed \`${KEY}\``);
    expect(rescans.count).toBe(1);
    await run(`/kawal dismiss ${KEY}`, 'write');
    expect(said.at(-1)).toContain('was already dismissed');
    expect(rescans.count).toBe(1);
    await run(`/kawal undismiss ${KEY}`, 'write');
    expect(state.aiDismissedKeys(7).size).toBe(0);
    expect(rescans.count).toBe(2);
  });

  it('FR-APP-12: needs write access', async () => {
    await run(`/kawal dismiss ${KEY} nope`, 'read', 'reader');
    expect(said).toEqual(['@reader Kawal commands need write access to this repository.']);
    expect(state.aiDismissedKeys(7).size).toBe(0);
    expect(rescans.count).toBe(0);
  });

  it('refuses an ID the latest AI review did not show', async () => {
    const other = dismissKey('src/other.ts', 'return secretThing();');
    await run(`/kawal dismiss ${other} guess`, 'write');
    expect(said.at(-1)).toContain("isn't an item of this pull request's latest AI review");
    expect(state.aiDismissedKeys(7).size).toBe(0);
  });

  it("lets the pull request's author dismiss: AI items never block", async () => {
    await run(`/kawal dismiss ${KEY} mine`, 'write', 'author1', 'author1');
    expect(state.aiDismissedKeys(7)).toEqual(new Set([KEY]));
  });
});

describe('FR-AI-14: /kawal review', () => {
  it('refuses when the AI review is not switched on for the repository', async () => {
    await run('/kawal review', 'write');
    expect(said.at(-1)).toContain('not switched on');
    expect(rescans.count).toBe(0);
  });

  it('runs a scan that forces the AI review where the server allows it', async () => {
    const deps = depsFor('write', 'author1');
    const withAi = {
      ...deps,
      ai: { config: { repositories: '*' }, provider: {} },
    } as unknown as WorkerDeps;
    const command = parseCommand('/kawal review');
    if (command === undefined) {
      throw new Error('not a command');
    }
    await handleCommand(withAi, event('maya'), command, 'd-2');
    expect(rescans.count).toBe(1);
  });
});

describe('FR-APP-12: a scan command a newer scan already answered is skipped', () => {
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const logged: string[] = [];
  const before = 500; // the scan below started at 1000 ms
  const after = 2_000;

  /** Runs `command` as `maya` with a logging, write-access world; `receivedAt` puts its delivery in the inbox. */
  async function runLogged(commandText: string, receivedAt?: number) {
    const command = parseCommand(commandText);
    if (command === undefined) {
      throw new Error('not a command');
    }
    if (receivedAt !== undefined) {
      const scanStart = now;
      now = receivedAt;
      state.accept('d-9', 'issue_comment', '{}');
      now = scanStart;
    }
    const deps = { ...depsFor('write', 'author1'), log: (line: string) => logged.push(line) };
    const withAi = { ...deps, ai: { config: { repositories: '*' }, provider: {} } };
    await handleCommand(withAi as unknown as WorkerDeps, event('maya'), command, 'd-9');
  }

  beforeEach(() => {
    logged.length = 0;
    state.claimAnalysis(`7:12:${head}:c-1`, 'c-1'); // a command's scan, started at 1000 ms
  });

  it.each(['/kawal scan', '/kawal rescan'])(
    'skips %s received before the scan started, with one log line and no reply',
    async (text) => {
      await runLogged(text, before);
      expect(rescans.count).toBe(0);
      expect(said).toEqual([]);
      expect(logged).toEqual([
        `commands: ${text} on #12 by maya skipped: a scan of this commit started after the comment arrived`,
      ]);
    },
  );

  it('does not count a scan that failed: the waiting command is the next try', async () => {
    state.setAnalysisError(`7:12:${head}:c-1`, 'SCAN_FAILED');
    await runLogged('/kawal rescan', before);
    expect(rescans.count).toBe(1);
  });

  it('does not count the scan a push started: a fork waiting for approval has one that never scanned', async () => {
    state.releaseAnalysis(`7:12:${head}:c-1`);
    state.claimAnalysis(`7:12:${head}:${base}`, 'push-1');
    await runLogged('/kawal scan', before);
    expect(rescans.count).toBe(1);
  });

  it('still runs a command received after the last scan started, or in the same millisecond', async () => {
    await runLogged('/kawal rescan', after);
    expect(rescans.count).toBe(1);
    state.releaseAnalysis(`7:12:${head}:c-1`);
    now = after;
    state.claimAnalysis(`7:12:${head}:c-2`, 'c-2'); // started in the millisecond d-9 arrived
    await runLogged('/kawal rescan');
    expect(rescans.count).toBe(2);
  });

  it('does not skip when the delivery is not in the inbox', async () => {
    await runLogged('/kawal rescan');
    expect(rescans.count).toBe(1);
  });

  it('is not fooled by a scan of another pull request or head', async () => {
    state.releaseAnalysis(`7:12:${head}:c-1`);
    state.claimAnalysis(`7:120:${head}:c-3`, 'c-3'); // another pull request
    state.claimAnalysis(`7:12:${'d'.repeat(40)}:c-4`, 'c-4'); // another head
    await runLogged('/kawal rescan', before);
    expect(rescans.count).toBe(1);
  });

  it('never skips /kawal review', async () => {
    await runLogged('/kawal review', before);
    expect(rescans.count).toBe(1);
    expect(logged.some((line) => line.includes('skipped'))).toBe(false);
  });
});
