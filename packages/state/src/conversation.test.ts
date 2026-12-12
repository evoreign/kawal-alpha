import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ServiceState } from './inbox.ts';

let dir: string;
let clock = 0;
const open = () => new ServiceState(path.join(dir, 'kawal.db'), () => (clock += 1));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-state-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('B7: an ignore records its tier, author and pull request', () => {
  it('keeps the tier in the audit trail and finds the ignores of one author, ignoring case', () => {
    const state = open();
    const warn = 'a'.repeat(64);
    const other = 'b'.repeat(64);
    state.ignore(7, warn, { author: 'Maya', reason: 'test data', pullNumber: 12, tier: 'warn' });
    state.ignore(7, other, { author: 'sam', reason: 'test data', pullNumber: 13 });
    expect(state.ignoreOf(7, warn)).toMatchObject({ author: 'Maya', pullNumber: 12, tier: 'warn' });
    expect(state.ignoredFingerprintsBy(7, ['maya'])).toEqual([warn]);
    expect(state.ignoredFingerprintsBy(7, ['SAM', 'MAYA'])).toEqual([warn, other]);
    expect(state.ignoredFingerprintsBy(7, [])).toEqual([]);
    expect(state.ignoreHistory(7).map((r) => [r.pullNumber, r.tier])).toEqual([
      [12, 'warn'],
      [13, undefined],
    ]);
    state.close();
  });
});

describe('FR-PR-10: pushers of a pull request', () => {
  it('keeps each login once, in lower case, per pull request, and purges them with the repository', () => {
    const state = open();
    state.recordPusher({ repositoryId: 7, pullNumber: 12 }, 'Maya');
    state.recordPusher({ repositoryId: 7, pullNumber: 12 }, 'maya');
    state.recordPusher({ repositoryId: 7, pullNumber: 12 }, 'Sam');
    state.recordPusher({ repositoryId: 7, pullNumber: 13 }, 'lee');
    state.recordPusher({ repositoryId: 8, pullNumber: 12 }, 'other');
    expect(state.pushers({ repositoryId: 7, pullNumber: 12 })).toEqual(['maya', 'sam']);
    state.purgeRepository(7);
    expect(state.pushers({ repositoryId: 7, pullNumber: 12 })).toEqual([]);
    expect(state.pushers({ repositoryId: 8, pullNumber: 12 })).toEqual(['other']);
    state.close();
  });
});

describe('V4: the summary has a version, and only the latest report may write', () => {
  it('counts up on each full report; an older version is no longer the latest', () => {
    const state = open();
    const pr = { repositoryId: 7, pullNumber: 12 };
    const first = state.nextSummaryVersion(pr);
    expect(state.isLatestSummary(pr, first)).toBe(true);
    const second = state.nextSummaryVersion(pr);
    expect(second).toBe(first + 1);
    expect(state.isLatestSummary(pr, first)).toBe(false);
    expect(state.isLatestSummary(pr, second)).toBe(true);
    state.close();
  });
});

describe('V5: verdicts per head commit; V6: the summary text Kawal last wrote', () => {
  it('lists the verdict of every pull request that scanned a head', () => {
    const state = open();
    state.recordVerdict(7, 'h1', 12, false);
    state.recordVerdict(7, 'h1', 13, true);
    state.recordVerdict(7, 'h2', 12, true);
    expect(state.verdictsForHead(7, 'h1')).toEqual([
      { pullNumber: 12, blocked: false },
      { pullNumber: 13, blocked: true },
    ]);
    state.close();
  });

  it('keeps the summary text with its comment', () => {
    const state = open();
    const pr = { repositoryId: 7, pullNumber: 12 };
    expect(state.summaryText(pr)).toBeUndefined();
    state.setSummaryComment(pr, 500);
    state.setSummaryText(pr, 'body');
    expect(state.summaryText(pr)).toBe('body');
    state.close();
  });
});
