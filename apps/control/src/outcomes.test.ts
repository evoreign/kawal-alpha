import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ServiceState } from '@kawal/state';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { recordPullOutcome } from './outcomes.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-outcome-log-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('FR-APP-16: the outcome log line', () => {
  it('counts only, tenant-scoped, with the 30 day rates and no finding text', () => {
    const state = new ServiceState(path.join(dir, 'kawal.db'), () => 5_000);
    const pr = { repositoryId: 7, pullNumber: 3 };
    state.openFinding(pr, 'fp-1', { body: 'SECRET-BODY eval(userInput)' });
    state.openFinding(pr, 'fp-2', { body: 'SECRET-BODY two' });
    state.openFinding(pr, 'fp-3', { body: 'SECRET-BODY three' });
    state.openFinding(pr, 'fp-4', { body: 'SECRET-BODY four' });
    state.closeFinding(pr, 'fp-1', 'fixed');
    state.ignore(7, 'fp-2', { author: 'dev', reason: 'SECRET-REASON', pullNumber: 3 });
    state.closeFinding(pr, 'fp-2', 'ignored');
    // Now on the base branch: never this pull request's, so not counted at all.
    state.closeFinding(pr, 'fp-4', 'baseline');
    const lines: string[] = [];
    recordPullOutcome(state, (l) => lines.push(l), {
      installationId: 42,
      repositoryId: 7,
      owner: 'acme',
      repo: 'shop',
      pullNumber: 3,
      merged: true,
    });
    expect(lines).toEqual([
      'outcome: [installation 42] acme/shop#3 merged: static shown=3 fixed=1 rejected=1 unresolved=1; ' +
        'ai shown=0 dismissed=0 gone=0 still=0; 30d: static acted=50% n=1; ai dismissed=n/a of 0 n=0',
    ]);
    expect(lines.join()).not.toMatch(/SECRET|eval|fp-/);
    state.close();
  });
});
