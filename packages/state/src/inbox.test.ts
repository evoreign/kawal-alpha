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

describe('FR-APP-01: the webhook inbox', () => {
  it('stores each delivery once and hands them out oldest first', () => {
    const state = open();
    expect(state.accept('d-1', 'pull_request', '{"n":1}')).toBe(true);
    expect(state.accept('d-2', 'pull_request', '{"n":2}')).toBe(true);
    expect(state.accept('d-1', 'pull_request', '{"n":1}')).toBe(false); // redelivery
    expect(state.next()).toEqual({
      id: 'd-1',
      event: 'pull_request',
      payload: '{"n":1}',
      attempts: 1,
    });
    state.finish('d-1');
    expect(state.next()?.id).toBe('d-2');
    state.finish('d-2', 'GITHUB_API_FAILED');
    expect(state.next()).toBeUndefined();
    state.close();
  });

  it('keeps deliveries across restarts and retries work that was interrupted', () => {
    const first = open();
    first.accept('d-1', 'pull_request', '{}');
    expect(first.next()?.attempts).toBe(1);
    first.close(); // stopped mid-work
    const second = open();
    expect(second.next()).toMatchObject({ id: 'd-1', attempts: 2 });
    expect(second.accept('d-1', 'pull_request', '{}')).toBe(false);
    second.close();
  });
});

describe('FR-APP-05: one analysis per push', () => {
  it('claims an analysis key once', () => {
    const state = open();
    expect(state.claimAnalysis('7:12:abc', 'd-1')).toEqual({});
    expect(state.claimAnalysis('7:12:abc', 'd-2')).toBeUndefined();
    expect(state.claimAnalysis('7:12:def', 'd-3')).toEqual({});
    state.close();
  });

  it('resumes an unfinished analysis for the same delivery, with its check run', () => {
    const first = open();
    first.claimAnalysis('7:12:abc', 'd-1');
    first.setAnalysisCheckRun('7:12:abc', 55);
    first.close(); // stopped mid-scan
    const second = open();
    expect(second.claimAnalysis('7:12:abc', 'd-1')).toEqual({ checkRunId: 55 });
    expect(second.claimAnalysis('7:12:abc', 'd-2')).toBeUndefined();
    expect(second.unfinishedCheckRun('7:12:abc')).toBe(55);
    second.completeAnalysis('7:12:abc');
    expect(second.claimAnalysis('7:12:abc', 'd-1')).toBeUndefined();
    expect(second.unfinishedCheckRun('7:12:abc')).toBeUndefined();
    second.close();
  });
});

describe('FR-PR-06: what Kawal reported on a pull request', () => {
  const pr = { repositoryId: 7, pullNumber: 12 };

  it('keeps open findings with their comments, closes them, and reopens them', () => {
    const state = open();
    state.openFinding(pr, 'fp-1', { commentId: 900, body: 'one' });
    state.openFinding(pr, 'fp-2', { body: 'two' });
    state.openFinding({ repositoryId: 7, pullNumber: 13 }, 'fp-1', { body: 'other PR' });
    expect(state.openFindings(pr)).toEqual(
      new Map([
        ['fp-1', { commentId: 900, body: 'one' }],
        ['fp-2', { body: 'two' }],
      ]),
    );
    state.closeFinding(pr, 'fp-1');
    expect([...state.openFindings(pr).keys()]).toEqual(['fp-2']);
    state.openFinding(pr, 'fp-1', { commentId: 901, body: 'again' });
    expect(state.openFindings(pr).get('fp-1')).toEqual({ commentId: 901, body: 'again' });
    state.close();
  });

  it('remembers the summary comment', () => {
    const state = open();
    expect(state.summaryComment(pr)).toBeUndefined();
    state.setSummaryComment(pr, 500);
    state.setSummaryComment(pr, 501);
    expect(state.summaryComment(pr)).toBe(501);
    state.close();
  });
});

describe('FR-PR-10: ignores are kept with who, why, and where', () => {
  it('ignores a finding once, revokes it, and keeps both in the audit trail', () => {
    const state = open();
    expect(
      state.ignore(7, 'fp-1', { author: 'maya', reason: 'test fixture', pullNumber: 12 }),
    ).toBe(true);
    expect(state.ignore(7, 'fp-1', { author: 'li', reason: 'again', pullNumber: 13 })).toBe(false);
    expect(state.ignoredFingerprints(7)).toEqual(['fp-1']);
    expect(state.ignoredFingerprints(8)).toEqual([]);
    expect(state.ignoreOf(7, 'fp-1')).toEqual({
      author: 'maya',
      reason: 'test fixture',
      pullNumber: 12,
    });
    expect(state.unignore(7, 'fp-1', 'li')).toBe(true);
    expect(state.unignore(7, 'fp-1', 'li')).toBe(false);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    expect(state.ignoreHistory(7)).toMatchObject([
      {
        fingerprint: 'fp-1',
        author: 'maya',
        reason: 'test fixture',
        pullNumber: 12,
        revokedBy: 'li',
      },
    ]);
    state.close();
  });

  it('finds a finding of the latest scan by its ID', () => {
    const state = open();
    const pr = { repositoryId: 7, pullNumber: 12 };
    state.setScanFindings(pr, [{ id: 'dep-1', fingerprint: 'fp-1', tier: 'block' }]);
    expect(state.scanFinding(pr, 'dep-1')).toEqual({ fingerprint: 'fp-1', tier: 'block' });
    state.setScanFindings(pr, [{ id: 'dep-2', fingerprint: 'fp-2', tier: 'warn' }]);
    expect(state.scanFinding(pr, 'dep-1')).toBeUndefined();
    state.close();
  });
});

describe('S-D3: retention of finished analyses and model-call records', () => {
  it('removes old finished analyses and calls and keeps unfinished and recent ones', () => {
    let now = 1_000;
    const state = new ServiceState(path.join(dir, 'kawal.db'), () => now);
    const day = 24 * 3600 * 1000;
    const pr = { repositoryId: 1, pullNumber: 1 };
    state.claimAnalysis('1:1:old-done', 'd1');
    state.completeAnalysis('1:1:old-done');
    state.claimAnalysis('1:1:old-open', 'd2');
    state.recordAiCall(1, pr, 'sha-old', '{}');
    now += 91 * day;
    state.claimAnalysis('1:1:new-done', 'd3');
    state.completeAnalysis('1:1:new-done');
    state.recordAiCall(1, pr, 'sha-new', '{}');
    expect(state.pruneAnalyses(90 * day)).toBe(1);
    expect(state.pruneAiCalls(90 * day)).toBe(1);
    expect(state.analysisExists('1:1:old-done')).toBe(false);
    expect(state.analysisExists('1:1:old-open')).toBe(true);
    expect(state.analysisExists('1:1:new-done')).toBe(true);
    expect(state.aiCalls(pr).map((call) => call.headSha)).toEqual(['sha-new']);
    state.close();
  });
});

describe('FR-APP-03: the reason a scan failed', () => {
  it('adds the error column to a database created without it', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const file = path.join(dir, 'old-analyses.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE analyses (key TEXT PRIMARY KEY, delivery_id TEXT NOT NULL,
      started_at INTEGER NOT NULL, check_run_id INTEGER, completed_at INTEGER)`);
    old.exec("INSERT INTO analyses (key, delivery_id, started_at) VALUES ('k', 'd', 1)");
    old.close();
    const state = new ServiceState(file, () => 5);
    expect(state.analysisError('k')).toBeUndefined();
    state.setAnalysisError('k', 'SCAN_FAILED: boom');
    expect(state.analysisError('k')).toBe('SCAN_FAILED: boom');
    state.close();
  });

  it('stores the reason of an analysis and knows nothing of an unknown key', () => {
    const state = open();
    state.claimAnalysis('7:12:abc', 'd-1');
    expect(state.analysisError('7:12:abc')).toBeUndefined();
    state.setAnalysisError('7:12:abc', 'An internal error occurred.');
    expect(state.analysisError('7:12:abc')).toBe('An internal error occurred.');
    expect(state.analysisError('nope')).toBeUndefined();
    state.close();
  });
});

describe('PR-B: retries and stale analyses', () => {
  it('a retried delivery waits for its backoff, and an older database gets the column', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const file = path.join(dir, 'old.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE deliveries (id TEXT PRIMARY KEY, event TEXT NOT NULL,
      payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, received_at INTEGER NOT NULL,
      finished_at INTEGER, error TEXT)`);
    old.close();
    let now = 1000;
    const state = new ServiceState(file, () => now);
    state.accept('d-1', 'check_run', '{}');
    expect(state.next()?.attempts).toBe(1);
    state.retry('d-1', 'boom', 30_000);
    expect(state.next()).toBeUndefined();
    now = 31_000;
    expect(state.next()?.attempts).toBe(2);
    state.close();
  });

  it('finds claims and checks that nothing works on any more, not live ones', () => {
    let now = 0;
    const state = new ServiceState(path.join(dir, 'kawal.db'), () => now);
    state.accept('d-1', 'pull_request', '{}');
    state.next(); // working
    state.claimAnalysis('7:1:a:b', 'd-1');
    state.claimAnalysis('7:2:a:b', 'd-1');
    state.setAnalysisCheckRun('7:2:a:b', 55);
    now = 1000;
    expect(state.staleClaim('7:1:a:b', 500)).toBeUndefined(); // its delivery is working
    expect(state.staleUnfinishedChecks(7, 500)).toEqual([]);
    state.finish('d-1');
    expect(state.staleClaim('7:1:a:b', 500)).toBe(0);
    expect(state.staleClaim('7:1:a:b', 5000)).toBeUndefined(); // not old enough
    expect(state.staleUnfinishedChecks(7, 500)).toEqual([{ key: '7:2:a:b', checkRunId: 55 }]);
    state.close();
  });

  it('knows a completed rescan of a head by its key, which ends with its delivery ID', () => {
    const state = open();
    state.claimAnalysis('7:12:head:c-1', 'c-1');
    expect(state.completedRescanExists(7, 12, 'head')).toBe(false);
    state.completeAnalysis('7:12:head:c-1');
    expect(state.completedRescanExists(7, 12, 'head')).toBe(true);
    state.claimAnalysis('7:13:head:base', 'd-1'); // an automatic analysis: base, not delivery
    state.completeAnalysis('7:13:head:base');
    expect(state.completedRescanExists(7, 13, 'head')).toBe(false);
    state.close();
  });
});

describe('H4: a purge removes the raw deliveries of a repository', () => {
  const payload = (id: number) => JSON.stringify({ repository: { id } });

  it('deletes its finished deliveries, keeps others, and marks the unfinished', () => {
    const state = open();
    state.accept('a', 'pull_request', payload(7));
    state.accept('b', 'pull_request', payload(8));
    state.accept('c', 'pull_request', payload(7));
    state.accept('d', 'installation', '{}');
    expect(state.next()?.id).toBe('a');
    state.finish('a');
    state.purgeRepository(7);
    // a is gone; c (pending) is kept but dropped; b and d are untouched
    const seen = [state.next(), state.next(), state.next()];
    expect(seen.map((d) => [d?.id, d?.dropped ?? false])).toEqual([
      ['b', false],
      ['c', true],
      ['d', false],
    ]);
    expect(state.next()).toBeUndefined();
    state.close();
  });
});

describe('FR-APP-12: when the latest scan of a commit started', () => {
  const key = '7:12:head:base';

  it('is the latest start among the base key and its delivery-suffixed keys', () => {
    clock = 100;
    const state = open();
    expect(state.latestAnalysisStart([key])).toBeUndefined(); // no analysis
    state.claimAnalysis(key, 'd-1');
    const first = state.latestAnalysisStart([key]);
    state.claimAnalysis(`${key}:d-2`, 'd-2'); // a rescan
    const second = state.latestAnalysisStart([key]);
    expect(first).toBeDefined();
    expect(second).toBeGreaterThan(first ?? 0);
    state.close();
  });

  it('does not match another pull request, head or base that shares a prefix', () => {
    const state = open();
    state.claimAnalysis('7:123:head:base', 'd-1'); // `…:12` versus `…:123`
    state.claimAnalysis('7:12:head:base2', 'd-2');
    state.claimAnalysis('7:12:head:base:x:y', 'd-3'); // a suffix that is not its delivery ID
    state.claimAnalysis('7:12:head2:base', 'd-4');
    expect(state.latestAnalysisStart([key])).toBeUndefined();
    state.close();
  });

  it('treats % and _ as plain characters', () => {
    const state = open();
    state.claimAnalysis('7:12:h%d:base:d-1', 'd-1');
    expect(state.latestAnalysisStart(['7:12:h%d:base'])).toBeDefined();
    expect(state.latestAnalysisStart(['7:12:h_d:base'])).toBeUndefined();
    expect(state.latestAnalysisStart(['%'])).toBeUndefined();
    state.close();
  });

  it('leaves out an analysis with a recorded error', () => {
    clock = 100;
    const state = open();
    state.claimAnalysis(`${key}:d-1`, 'd-1');
    clock = 200;
    state.claimAnalysis(`${key}:d-2`, 'd-2');
    state.setAnalysisError(`${key}:d-2`, 'SCAN_FAILED');
    expect(state.latestAnalysisStart([key])).toBe(101); // the test clock ticks on every read
    state.setAnalysisError(`${key}:d-1`, 'SCAN_FAILED');
    expect(state.latestAnalysisStart([key])).toBeUndefined();
    state.close();
  });

  it('knows when a delivery was received, and nothing about one it never saw', () => {
    clock = 300;
    const state = open();
    state.accept('c-1', 'issue_comment', '{}');
    clock = 900;
    state.accept('c-1', 'issue_comment', '{}'); // a redelivery keeps the first time
    expect(state.deliveryReceivedAt('c-1')).toBe(301);
    expect(state.deliveryReceivedAt('c-2')).toBeUndefined();
    state.close();
  });

  it('takes the latest over several keys', () => {
    const state = open();
    state.claimAnalysis('7:12:head:base', 'd-1');
    state.claimAnalysis('7:12:head:d-2', 'd-2'); // a rescan, which has no base in its key
    const both = state.latestAnalysisStart([key, '7:12:head']);
    expect(both).toBe(state.latestAnalysisStart(['7:12:head']));
    expect(both).toBeGreaterThan(state.latestAnalysisStart([key]) ?? 0);
    state.close();
  });
});
