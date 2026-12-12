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

const PR = { repositoryId: 7, pullNumber: 12 };
const OLD = 'a'.repeat(64);
const A = 'b'.repeat(64);
const B = 'c'.repeat(64);

describe('I2: what is recorded under an old fingerprint moves to the new ones', () => {
  it('copies the ignore to each new fingerprint, and moves the comment to the first', () => {
    const state = open();
    state.ignore(7, OLD, {
      author: 'maya',
      reason: 'false positive: tests only',
      pullNumber: 3,
      tier: 'block',
    });
    state.openFinding(PR, OLD, { commentId: 900, body: 'the comment' });
    state.setScanFindings(PR, [{ id: 'dep-old', fingerprint: OLD, tier: 'block' }]);

    state.carryOver(PR, [{ from: OLD, to: [A, B] }]);

    // Each manifest has its own copy of the ignore, with who and why, and the old one stays.
    for (const fingerprint of [A, B]) {
      expect(state.ignoreOf(7, fingerprint)).toEqual({
        author: 'maya',
        reason: 'false positive: tests only',
        pullNumber: 3,
        tier: 'block',
      });
    }
    expect(state.ignoreOf(7, OLD)).toBeDefined();
    // The comment follows the first one; nothing is left under the old fingerprint.
    expect([...state.openFindings(PR)]).toEqual([[A, { commentId: 900, body: 'the comment' }]]);
    expect(state.scanFindingByFingerprint(PR, A)).toBeDefined();
    expect(state.scanFindingByFingerprint(PR, OLD)).toBeUndefined();
    state.close();
  });

  it('never overwrites a fingerprint it has seen: an ignore that was undone stays undone', () => {
    const state = open();
    state.ignore(7, OLD, { author: 'maya', reason: 'false positive: x', pullNumber: 3 });
    state.ignore(7, A, { author: 'maya', reason: 'false positive: x', pullNumber: 3 });
    state.unignore(7, A, 'maya');
    state.openFinding(PR, OLD, { commentId: 900, body: 'old' });
    state.openFinding(PR, A, { commentId: 901, body: 'already reported' });

    state.carryOver(PR, [{ from: OLD, to: [A] }]);

    expect(state.ignoreOf(7, A)).toBeUndefined();
    expect(state.openFindings(PR).get(A)).toEqual({ commentId: 901, body: 'already reported' });
    state.close();
  });

  it('remembers an un-ignored copy, so the old ignore no longer covers that manifest', () => {
    const state = open();
    state.ignore(7, OLD, { author: 'maya', reason: 'false positive: x', pullNumber: 3 });
    state.carryOver(PR, [{ from: OLD, to: [A, B] }]);
    state.unignore(7, A, 'maya');
    expect(state.explicitlyUnignored(7)).toEqual([A]);
    expect(state.ignoredFingerprints(7)).toEqual([OLD, B].toSorted());
    // Ignoring it again takes it off the list.
    state.ignore(7, A, { author: 'maya', reason: 'false positive: x', pullNumber: 4 });
    expect(state.explicitlyUnignored(7)).toEqual([]);
    expect(state.explicitlyUnignored(8)).toEqual([]);
    state.close();
  });

  it('does nothing for a fingerprint with nothing recorded', () => {
    const state = open();
    state.carryOver(PR, [{ from: OLD, to: [A] }]);
    expect(state.ignoredFingerprints(7)).toEqual([]);
    expect(state.openFindings(PR).size).toBe(0);
    state.close();
  });
});

describe('I4: a closed finding keeps its comment for a comeback', () => {
  it('finds the comment of a closed finding, and nothing for an open one', () => {
    const state = open();
    state.openFinding(PR, A, { commentId: 900, body: 'text' });
    expect(state.closedFinding(PR, A)).toBeUndefined();
    state.closeFinding(PR, A);
    expect(state.closedFinding(PR, A)).toEqual({ commentId: 900, body: 'text' });
    state.openFinding(PR, A, { commentId: 900, body: 'text again' });
    expect(state.closedFinding(PR, A)).toBeUndefined();
    state.close();
  });
});

describe('I5: the advisories one comment speaks for', () => {
  it('lists the owner and the findings grouped under the comment, open or closed', () => {
    const state = open();
    state.openFinding(PR, A, { commentId: 900, body: 'owner' });
    state.openFinding(PR, B, { groupCommentId: 900, body: 'member' });
    state.closeFinding(PR, B);
    expect(state.commentGroup(PR, 900)).toEqual([
      { fingerprint: A, open: true, owner: true, body: 'owner' },
      { fingerprint: B, open: false, owner: false, body: 'member' },
    ]);
    expect(state.openFindings(PR).get(A)).toEqual({ commentId: 900, body: 'owner' });
    state.close();
  });

  it('adds the column to a database made before it', () => {
    const first = open();
    first.openFinding(PR, A, { commentId: 900, body: 'owner' });
    first.close();
    const second = open();
    expect(second.openFindings(PR).get(A)).toEqual({ commentId: 900, body: 'owner' });
    second.close();
  });
});
