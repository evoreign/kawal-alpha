import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ServiceState } from './inbox.ts';

let dir: string;
let file: string;
const pr = { repositoryId: 7, pullNumber: 12 };
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-state-ui-'));
  file = path.join(dir, 'kawal.db');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("state for GitHub's own UI", () => {
  it('finds a finding by its comment, open or closed, and reopens it with its comment', () => {
    const state = new ServiceState(file, () => 1);
    state.openFinding(pr, 'fp-1', { commentId: 900, body: 'original' });
    expect(state.findingByComment(pr, 900)).toEqual({
      fingerprint: 'fp-1',
      open: true,
      body: 'original',
    });
    state.closeFinding(pr, 'fp-1');
    expect(state.findingByComment(pr, 900)?.open).toBe(false);
    expect(state.reopenFinding(pr, 'fp-1')).toEqual({ commentId: 900, body: 'original' });
    expect(state.openFindings(pr).has('fp-1')).toBe(true);
    expect(state.findingByComment(pr, 901)).toBeUndefined();
    state.close();
  });

  it('keeps explanations of the latest scan and finds the pull request of a head commit', () => {
    const state = new ServiceState(file, () => 1);
    state.setScanFindings(pr, [
      { id: 'dep-1', fingerprint: 'fp-1', tier: 'block', explanation: 'why' },
    ]);
    expect(state.scanFindingByFingerprint(pr, 'fp-1')).toEqual({
      id: 'dep-1',
      tier: 'block',
      explanation: 'why',
    });
    state.recordHead(7, 'abc', 12);
    expect(state.pullForHead(7, 'abc')).toBe(12);
    expect(state.pullForHead(7, 'def')).toBeUndefined();
    state.close();
  });

  it('adds the explanation column to a database made by an earlier version', () => {
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE pr_scan_findings (
      repository_id INTEGER NOT NULL, pull_number INTEGER NOT NULL, finding_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL, tier TEXT NOT NULL,
      PRIMARY KEY (repository_id, pull_number, finding_id))`);
    old.exec(`INSERT INTO pr_scan_findings VALUES (7, 12, 'dep-1', 'fp-1', 'warn')`);
    old.close();
    const state = new ServiceState(file, () => 1);
    expect(state.scanFindingByFingerprint(pr, 'fp-1')).toEqual({
      id: 'dep-1',
      tier: 'warn',
      explanation: '',
    });
    state.close();
  });
});

describe('FR-APP-13: installations come and go', () => {
  it('pauses and resumes an installation', () => {
    const state = new ServiceState(file, () => 1);
    expect(state.isSuspended(42)).toBe(false);
    state.setSuspended(42, true);
    expect(state.isSuspended(42)).toBe(true);
    state.setSuspended(42, false);
    expect(state.isSuspended(42)).toBe(false);
    state.close();
  });

  it('deletes everything about a removed repository, and nothing about others', () => {
    const state = new ServiceState(file, () => 1);
    for (const repositoryId of [7, 8]) {
      const ref = { repositoryId, pullNumber: 12 };
      state.openFinding(ref, 'fp-1', { commentId: 900, body: 'b' });
      state.setScanFindings(ref, [{ id: 'dep-1', fingerprint: 'fp-1', tier: 'block' }]);
      state.setSummaryComment(ref, 500);
      state.recordHead(repositoryId, 'abc', 12);
      state.ignore(repositoryId, 'fp-1', { author: 'maya', reason: 'test', pullNumber: 12 });
      state.claimAnalysis(`${String(repositoryId)}:12:abc:def`, 'd-1');
    }
    state.purgeRepository(7);
    const seven = { repositoryId: 7, pullNumber: 12 };
    expect(state.openFindings(seven).size).toBe(0);
    expect(state.scanFinding(seven, 'dep-1')).toBeUndefined();
    expect(state.summaryComment(seven)).toBeUndefined();
    expect(state.pullForHead(7, 'abc')).toBeUndefined();
    expect(state.ignoreHistory(7)).toEqual([]);
    expect(state.claimAnalysis('7:12:abc:def', 'd-2')).toEqual({});
    expect(state.openFindings({ repositoryId: 8, pullNumber: 12 }).size).toBe(1);
    expect(state.ignoreHistory(8)).toHaveLength(1);
    state.close();
  });

  it('prunes finished deliveries after a while, but never pending ones', () => {
    let now = 0;
    const state = new ServiceState(file, () => now);
    state.accept('d-1', 'pull_request', '{}');
    state.accept('d-2', 'pull_request', '{}');
    state.next();
    state.finish('d-1');
    now = 31 * 24 * 3600 * 1000;
    expect(state.pruneDeliveries(30 * 24 * 3600 * 1000)).toBe(1);
    expect(state.next()?.id).toBe('d-2');
    state.close();
  });
});

describe('FR-APP-01: deliveries in the order they arrived', () => {
  it('keeps arrival order for deliveries received in the same millisecond', () => {
    const state = new ServiceState(file, () => 5);
    state.accept('zzz', 'installation', '{}');
    state.accept('aaa', 'pull_request', '{}');
    expect(state.next()?.id).toBe('zzz');
    expect(state.next()?.id).toBe('aaa');
    state.close();
  });
});

describe('ADR-013: a quiet period before a pull request is scanned', () => {
  it('holds pull request deliveries back for the quiet period, and nothing else', () => {
    let now = 1000;
    const state = new ServiceState(file, () => now);
    state.accept('pr-1', 'pull_request', '{}');
    now = 1500;
    state.accept('comment-1', 'issue_comment', '{}');
    now = 1800;
    state.accept('pr-2', 'pull_request', '{}');
    // Neither pull request has been quiet for 1000 ms yet: only the comment may start.
    expect(state.next(1000)?.id).toBe('comment-1');
    expect(state.next(1000)).toBeUndefined();
    now = 2000; // pr-1 has been pending 1000 ms; pr-2 only 200
    expect(state.next(1000)?.id).toBe('pr-1');
    expect(state.next(1000)).toBeUndefined();
    now = 2800;
    expect(state.next(1000)?.id).toBe('pr-2');
    state.close();
  });

  it('hands out everything at once without a quiet period', () => {
    const state = new ServiceState(file, () => 5);
    state.accept('pr-1', 'pull_request', '{}');
    expect(state.next()?.id).toBe('pr-1');
    state.close();
  });
});
