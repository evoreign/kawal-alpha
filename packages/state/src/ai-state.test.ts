import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ServiceState } from './inbox.ts';

let dir: string;
let file: string;
const pr = { repositoryId: 7, pullNumber: 12 };
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-state-ai-'));
  file = path.join(dir, 'kawal.db');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('FR-AI-06: the state keeps what the AI review has cost', () => {
  it('adds spend per pull request across pushes, and per installation per month', () => {
    const state = new ServiceState(file, () => 1);
    expect(state.aiSpent(1, pr, '2026-11')).toEqual({ pullRequestUsd: 0, monthUsd: 0 });
    state.addAiSpend(1, pr, '2026-11', 0.01);
    state.addAiSpend(1, pr, '2026-11', 0.02);
    state.addAiSpend(1, { repositoryId: 8, pullNumber: 3 }, '2026-11', 0.5);
    state.addAiSpend(1, pr, '2026-12', 0.04);
    state.addAiSpend(2, { repositoryId: 9, pullNumber: 1 }, '2026-11', 9);
    const november = state.aiSpent(1, pr, '2026-11');
    expect(november.pullRequestUsd).toBeCloseTo(0.07, 9);
    expect(november.monthUsd).toBeCloseTo(0.53, 9);
    expect(state.aiSpent(2, pr, '2026-11')).toEqual({ pullRequestUsd: 0, monthUsd: 9 });
    state.close();
  });

  it('ignores a spend that is zero, negative or not a number', () => {
    const state = new ServiceState(file, () => 1);
    state.addAiSpend(1, pr, '2026-11', 0);
    state.addAiSpend(1, pr, '2026-11', -3);
    state.addAiSpend(1, pr, '2026-11', Number.NaN);
    expect(state.aiSpent(1, pr, '2026-11').pullRequestUsd).toBe(0);
    state.close();
  });

  it('keeps spend across a restart', () => {
    const first = new ServiceState(file, () => 1);
    first.addAiSpend(1, pr, '2026-11', 0.03);
    first.close();
    const second = new ServiceState(file, () => 1);
    expect(second.aiSpent(1, pr, '2026-11').monthUsd).toBeCloseTo(0.03, 9);
    second.close();
  });
});

describe('FR-AI-06: the state keeps model answers so an unchanged chunk is not asked again', () => {
  it('stores an answer per repository and key, replaces it, and forgets old ones', () => {
    let now = 1_000;
    const state = new ServiceState(file, () => now);
    expect(state.aiCacheGet(7, 'k')).toBeUndefined();
    state.aiCacheSet(7, 'k', 'one');
    state.aiCacheSet(7, 'k', 'two');
    expect(state.aiCacheGet(7, 'k')).toBe('two');
    expect(state.aiCacheGet(8, 'k')).toBeUndefined();
    now = 5_000;
    state.aiCacheSet(7, 'fresh', 'x');
    expect(state.pruneAiCache(2_000)).toBe(1);
    expect(state.aiCacheGet(7, 'k')).toBeUndefined();
    expect(state.aiCacheGet(7, 'fresh')).toBe('x');
    state.close();
  });
});

describe('FR-AI-08: the state keeps the decision log of model calls', () => {
  it('lists the calls of a pull request in order, per head commit', () => {
    const state = new ServiceState(file, () => 1);
    state.recordAiCall(1, pr, 'aaa', '{"lane":"security"}');
    state.recordAiCall(1, pr, 'aaa', '{"lane":"logic"}');
    state.recordAiCall(1, { repositoryId: 8, pullNumber: 12 }, 'bbb', '{"lane":"other"}');
    expect(state.aiCalls(pr)).toEqual([
      { headSha: 'aaa', record: '{"lane":"security"}' },
      { headSha: 'aaa', record: '{"lane":"logic"}' },
    ]);
    state.close();
  });
});

describe('FR-APP-13: removing the App deletes what the AI review kept', () => {
  it('S-D5: purges cache and call records of the repository, and only of that one', () => {
    const state = new ServiceState(file, () => 1);
    const other = { repositoryId: 8, pullNumber: 1 };
    for (const ref of [pr, other]) {
      state.addAiSpend(1, ref, '2026-11', 0.02);
      state.aiCacheSet(ref.repositoryId, 'k', 'answer');
      state.recordAiCall(1, ref, 'sha', '{}');
      state.setAiItemKeys(ref, ['ai-0000000000000001']);
      state.dismissAiItem(ref.repositoryId, 'ai-0000000000000001', {
        author: 'maya',
        reason: 'x',
        pullNumber: 1,
      });
    }
    state.purgeRepository(7);
    expect(state.aiDismissedKeys(7).size).toBe(0);
    expect(state.hasAiItemKey(pr, 'ai-0000000000000001')).toBe(false);
    expect(state.aiDismissedKeys(8).size).toBe(1);
    expect(state.hasAiItemKey(other, 'ai-0000000000000001')).toBe(true);
    // S-D5: the repository's own spend rows go, but the month's total for the installation keeps
    // counting it (folded into an anonymous row), so a purge can't reset the monthly fuse.
    expect(state.aiSpent(1, pr, '2026-11').pullRequestUsd).toBe(0);
    expect(state.aiSpent(1, pr, '2026-11').monthUsd).toBeCloseTo(0.04, 9);
    expect(state.aiCacheGet(7, 'k')).toBeUndefined();
    expect(state.aiCalls(pr)).toEqual([]);
    expect(state.aiSpent(1, other, '2026-11').pullRequestUsd).toBeCloseTo(0.02, 9);
    expect(state.aiCacheGet(8, 'k')).toBe('answer');
    expect(state.aiCalls(other)).toHaveLength(1);
    state.close();
  });
});

describe('FR-AI-13: the state keeps dismissed AI items', () => {
  it('dismisses once, undismisses, and keeps the latest item keys per pull request', () => {
    const state = new ServiceState(file, () => 1);
    const by = { author: 'maya', reason: 'intended', pullNumber: 12 };
    expect(state.dismissAiItem(7, 'ai-aaaaaaaaaaaaaaaa', by)).toBe(true);
    expect(state.dismissAiItem(7, 'ai-aaaaaaaaaaaaaaaa', by)).toBe(false);
    expect(state.aiDismissedKeys(8).size).toBe(0);
    expect(state.undismissAiItem(7, 'ai-aaaaaaaaaaaaaaaa', 'jo')).toBe(true);
    expect(state.undismissAiItem(7, 'ai-aaaaaaaaaaaaaaaa', 'jo')).toBe(false);
    state.setAiItemKeys(pr, ['ai-1', 'ai-2']);
    state.setAiItemKeys(pr, ['ai-2']);
    expect(state.hasAiItemKey(pr, 'ai-1')).toBe(false);
    expect(state.hasAiItemKey(pr, 'ai-2')).toBe(true);
    state.close();
  });
});

describe('L3: the state keeps the AI check runs that are still open', () => {
  const open = {
    repositoryId: 7,
    pullNumber: 12,
    headSha: 'a'.repeat(40),
    installationId: 5,
    owner: 'acme',
    repo: 'shop',
    checkRunId: 77,
  };

  it('lists an open check until it is closed, and survives a reopen of the database', () => {
    const state = new ServiceState(file, () => 1);
    state.openAiCheck(open);
    state.close();
    const again = new ServiceState(file, () => 2);
    expect(again.openAiChecks()).toEqual([open]);
    again.closeAiCheck(pr, open.headSha);
    expect(again.openAiChecks()).toEqual([]);
    again.close();
  });

  it('is deleted with the rest when the repository is purged', () => {
    const state = new ServiceState(file, () => 9);
    state.openAiCheck(open);
    state.setAiForced(pr, 'h1');
    state.purgeRepository(7);
    expect(state.openAiChecks()).toEqual([]);
    expect(state.aiForced(pr, 'h1')).toBe(false);
    expect(state.purgedAt(7)).toBe(9);
    expect(state.purgedAt(8)).toBeUndefined();
    state.close();
  });
});

describe('A5: a forced AI review is remembered for the head', () => {
  it('holds for that head only, and a new head replaces the old one', () => {
    const state = new ServiceState(file, () => 1);
    expect(state.aiForced(pr, 'h1')).toBe(false);
    state.setAiForced(pr, 'h1');
    expect(state.aiForced(pr, 'h1')).toBe(true);
    expect(state.aiForced({ repositoryId: 7, pullNumber: 13 }, 'h1')).toBe(false);
    state.setAiForced(pr, 'h2');
    expect(state.aiForced(pr, 'h1')).toBe(false);
    expect(state.aiForced(pr, 'h2')).toBe(true);
    state.close();
  });
});

describe('FR-AI-18: the state keeps what the latest AI review showed, for the next one', () => {
  const item = (key: string) => ({
    key,
    file: 'src/a.ts',
    line: 3,
    quote: `q ${key}`,
    problem: 'p',
  });

  it('replaces shown items, keeps a dismissed one that was not shown again, and knows its reason', () => {
    const state = new ServiceState(file, () => 1);
    state.setAiItemMemory(pr, [item('ai-1'), item('ai-2')]);
    state.dismissAiItem(7, 'ai-2', { author: 'm', reason: 'old', pullNumber: 12 });
    state.undismissAiItem(7, 'ai-2', 'm');
    state.dismissAiItem(7, 'ai-2', { author: 'm', reason: 'by design', pullNumber: 12 });
    state.setAiItemMemory(pr, [item('ai-3')]);
    expect(state.aiItemMemory(pr).map((m) => m.key)).toEqual(['ai-2', 'ai-3']);
    expect(state.aiDismissalReasons(7)).toEqual(new Map([['ai-2', 'by design']]));
    expect(state.aiItemMemory({ repositoryId: 7, pullNumber: 13 })).toEqual([]);
    state.purgeRepository(7);
    expect(state.aiItemMemory(pr)).toEqual([]);
    state.close();
  });
});

describe("FR-DEC-13: the state keeps each repository's pull request sizes", () => {
  it('keeps one size per pull request, newest push wins, and survives a restart', () => {
    let now = 1;
    const first = new ServiceState(file, () => now);
    first.recordPrSize(1, { repositoryId: 7, pullNumber: 1 }, 10);
    now = 2;
    first.recordPrSize(1, { repositoryId: 7, pullNumber: 2 }, 30);
    now = 3;
    first.recordPrSize(1, { repositoryId: 7, pullNumber: 1 }, 20);
    first.close();
    const second = new ServiceState(file, () => now);
    expect(second.prSizes(1, pr)).toEqual([20, 30]);
    // The pull request being judged is left out of its own history.
    expect(second.prSizes(1, { repositoryId: 7, pullNumber: 1 })).toEqual([30]);
    second.close();
  });

  it('is scoped to the installation and the repository, skips empty sizes, and goes with a purge', () => {
    const state = new ServiceState(file, () => 1);
    state.recordPrSize(1, { repositoryId: 7, pullNumber: 1 }, 10);
    state.recordPrSize(2, { repositoryId: 7, pullNumber: 2 }, 99);
    state.recordPrSize(1, { repositoryId: 8, pullNumber: 3 }, 50);
    state.recordPrSize(1, { repositoryId: 7, pullNumber: 4 }, 0);
    state.recordPrSize(1, { repositoryId: 7, pullNumber: 5 }, Number.NaN);
    expect(state.prSizes(1, pr)).toEqual([10]);
    expect(state.prSizes(2, pr)).toEqual([99]);
    state.purgeRepository(7);
    expect(state.prSizes(1, pr)).toEqual([]);
    expect(state.prSizes(1, { repositoryId: 8, pullNumber: 9 })).toEqual([50]);
    state.close();
  });
});
