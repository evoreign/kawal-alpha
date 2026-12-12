import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ServiceState } from './inbox.ts';
import { OUTCOME_WINDOW_MS, classifyAiItems, classifyStaticFindings } from './outcomes.ts';
import { summarizeOutcomes } from './outcomes.ts';

let dir: string;
let clock = 1_000;
const open = () => new ServiceState(path.join(dir, 'kawal.db'), () => (clock += 1));
const pr = { repositoryId: 7, pullNumber: 3 };
const finding = { body: 'x' };
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-outcomes-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('FR-APP-16: classifying what became of findings', () => {
  it('fixed, rejected and unresolved, for static findings', () => {
    const counts = classifyStaticFindings(
      [
        { fingerprint: 'a', open: false },
        { fingerprint: 'b', open: false },
        { fingerprint: 'c', open: true },
        { fingerprint: 'd', open: true },
      ],
      new Set(['b', 'd']),
    );
    expect(counts).toEqual({ shown: 4, fixed: 1, rejected: 2, unresolved: 1 });
  });

  it('fixed, rejected and unresolved, for AI items', () => {
    const counts = classifyAiItems(['a', 'b', 'c'], new Set(['c', 'b']), new Set(['b']));
    expect(counts).toEqual({ shown: 3, fixed: 1, rejected: 1, unresolved: 1 });
  });

  it('a finding that was reopened and then fixed counts as fixed', () => {
    const state = open();
    state.openFinding(pr, 'fp', finding);
    state.closeFinding(pr, 'fp');
    state.reopenFinding(pr, 'fp');
    state.closeFinding(pr, 'fp');
    expect(state.recordOutcome(1, pr, true).static).toEqual({
      shown: 1,
      fixed: 1,
      rejected: 0,
      unresolved: 0,
    });
    state.close();
  });

  it('a finding that was ignored and then un-ignored is judged by its state, not the old ignore', () => {
    const state = open();
    state.openFinding(pr, 'fp', finding);
    state.ignore(7, 'fp', { author: 'a', reason: 'r', pullNumber: 3 });
    state.closeFinding(pr, 'fp');
    state.unignore(7, 'fp', 'a');
    state.reopenFinding(pr, 'fp');
    expect(state.recordOutcome(1, pr, false).static.unresolved).toBe(1);
    state.close();
  });

  it('an ignore made on another pull request does not make this one rejected', () => {
    const state = open();
    state.openFinding(pr, 'fp', finding);
    state.closeFinding(pr, 'fp');
    state.ignore(7, 'fp', { author: 'a', reason: 'r', pullNumber: 9 });
    expect(state.recordOutcome(1, pr, true).static).toMatchObject({ fixed: 1, rejected: 0 });
    state.close();
  });

  it('AI items: shown earlier and gone later are fixed; dismissed are rejected; the rest unresolved', () => {
    const state = open();
    state.setAiItemKeys(pr, ['k1', 'k2', 'k3']);
    state.setAiItemKeys(pr, ['k2', 'k3']); // k1 is gone
    state.dismissAiItem(7, 'k3', { author: 'a', reason: 'r', pullNumber: 3 });
    expect(state.recordOutcome(1, pr, true).ai).toEqual({
      shown: 3,
      fixed: 1,
      rejected: 1,
      unresolved: 1,
    });
    state.close();
  });

  it('keeps the outcome per installation: another installation sees nothing', () => {
    const state = open();
    state.openFinding(pr, 'fp', finding);
    state.recordOutcome(1, pr, true);
    expect(state.pullOutcomes(1, 7)).toHaveLength(1);
    expect(state.pullOutcomes(2, 7)).toHaveLength(0);
    expect(state.pullOutcomes(1, 8)).toHaveLength(0);
    state.purgeRepository(7);
    expect(state.pullOutcomes(1, 7)).toHaveLength(0);
    state.close();
  });

  it('the 30 day window uses the injected clock and leaves out empty rates', () => {
    const base = {
      merged: true,
      ai: { shown: 0, fixed: 0, rejected: 0, unresolved: 0 },
    };
    const now = 100 * OUTCOME_WINDOW_MS;
    const summary = summarizeOutcomes(
      [
        { ...base, closedAt: now - 1, static: { shown: 3, fixed: 2, rejected: 1, unresolved: 0 } },
        {
          ...base,
          closedAt: now - OUTCOME_WINDOW_MS,
          static: { shown: 9, fixed: 9, rejected: 0, unresolved: 0 },
        },
        { ...base, closedAt: now - 5, static: { shown: 1, fixed: 0, rejected: 0, unresolved: 1 } },
      ],
      now,
    );
    expect(summary.static).toMatchObject({ pullRequests: 2, fixed: 2, rejected: 1, unresolved: 1 });
    expect(summary.static.actedOn).toBeCloseTo(2 / 3);
    expect(summary.ai).toMatchObject({ pullRequests: 0, actedOn: undefined });
  });
});
