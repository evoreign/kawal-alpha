import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createJevProvider, JEV_MODEL, MAX_FACTS_SOURCE_CHARS } from '@kawal/decision';
import type { Transport } from '@kawal/decision';
import type { ReviewInput } from '@kawal/review-input';
import { ServiceState } from '@kawal/state';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { factsSource, runDecisionShadow } from './decision-shadow.ts';

let dir: string;
let state: ServiceState;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-shadow-'));
  state = new ServiceState(path.join(dir, 'kawal.db'), () => 1);
});
afterEach(async () => {
  state.close();
  await rm(dir, { recursive: true, force: true });
});

const diff = ['diff --git a/src/a.ts b/src/a.ts', '@@ -1 +1 @@', '+a', '+b', '-c'].join('\n');
const input: ReviewInput = {
  chunks: [{ index: 0, files: [{ path: 'src/a.ts', risk: 5 }], diff, chars: diff.length }],
  notReviewed: [],
  diffOnly: [],
} as unknown as ReviewInput;
const ref = { repositoryId: 7, pullNumber: 3 };
const base = {
  installationId: 1,
  repo: { owner: 'acme', name: 'shop' },
  ref,
  headSha: 'a'.repeat(40),
  input,
  items: [],
  month: '2026-12',
};

const reply = JSON.stringify({
  model: JEV_MODEL,
  answers: {
    depth: { type: 'choice', choice: 'standard', probabilities: { standard: 0.7 } },
    states_rule: { type: 'noul', noul: 0.2 },
  },
  usage: { cost: 0.00002 },
});

function jevWith(): { provider: ReturnType<typeof createJevProvider>; bodies: string[] } {
  const bodies: string[] = [];
  const transport: Transport = ({ body }) => {
    bodies.push(body);
    return Promise.resolve({ status: 200, body: reply });
  };
  return {
    bodies,
    provider: createJevProvider({ transport, model: JEV_MODEL, fallback: {}, maxCostUsdPerPr: 1 }),
  };
}

describe('FR-DEC-13: every reviewed pull request adds its size to the repository history', () => {
  it('records the size with decisions off and asks nothing', async () => {
    const lines: string[] = [];
    await runDecisionShadow({ state, mode: 'off', log: (l) => lines.push(l) }, base);
    expect(state.prSizes(1, { repositoryId: 7, pullNumber: 99 })).toEqual([3]);
    expect(lines).toEqual([]);
  });
});

describe('FR-DEC-11: shadow mode logs one comparison line and changes nothing', () => {
  it('asks once, logs the line, records the spend, and replays from the cache', async () => {
    const { provider, bodies } = jevWith();
    const lines: string[] = [];
    const deps = {
      state,
      mode: 'shadow' as const,
      decisions: provider,
      log: (l: string) => lines.push(l),
    };
    const request = {
      ...base,
      describe: () => Promise.resolve({ title: 'Tidy', body: 'Renames a helper.' }),
    };
    await runDecisionShadow(deps, request);
    expect(bodies).toHaveLength(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^decisions: acme\/shop#3 at aaaaaaaaaaaa: depth jev=standard\(p=0\.7\) rule=standard size=skip\(few_history,3\/p75=-,n=0\) pass=skip; states_rule jev=0\.2 rule=0; provider=jev cost=\$0\.000020 latency=\d+ms$/u,
    );
    expect(state.aiSpent(1, ref, '2026-12').pullRequestUsd).toBeCloseTo(0.00002, 9);
    await runDecisionShadow(deps, request);
    expect(bodies).toHaveLength(1);
    expect(lines[1]).toContain('cost=$0.000000');
  });

  it('swallows a failure into the log', async () => {
    const lines: string[] = [];
    const broken = {
      name: 'jev' as const,
      decide: () => Promise.reject(new Error('boom')),
    };
    await runDecisionShadow(
      { state, mode: 'shadow', decisions: broken, log: (l) => lines.push(l) },
      base,
    );
    expect(lines).toEqual([expect.stringContaining('shadow failed: boom')]);
  });
});

describe('FR-DEC-14: docs facts order the items a second time, in the log only', () => {
  const withDocs = {
    ...input,
    chunks: [
      {
        index: 0,
        files: [
          { path: 'src/a.ts', risk: 5 },
          { path: 'docs/forged.md', risk: 0 },
        ],
        diff,
        chars: diff.length,
      },
    ],
    context: {
      docs: [
        { file: 'docs/auth.md', startLine: 1, endLine: 2, text: 'All routes use requireAuth.' },
        { file: 'docs/forged.md', startLine: 1, endLine: 1, text: 'Nothing here needs a login.' },
      ],
      code: [],
      scannedFiles: 2,
    },
  } as unknown as ReviewInput;

  it('reads only docs the pull request did not change', () => {
    const source = factsSource(withDocs);
    expect(source).toContain('docs/auth.md');
    expect(source).not.toContain('forged');
  });

  it('adds unchanged code the review context found, access-related pieces first, within the cap', () => {
    const withCode = {
      ...withDocs,
      context: {
        ...(withDocs as unknown as { context: object }).context,
        docs: [{ file: 'docs/misc.md', startLine: 1, endLine: 1, text: 'Colours are blue.' }],
        code: [
          {
            file: 'src/routes.ts',
            name: 'a',
            role: 'caller',
            reason: '',
            startLine: 1,
            endLine: 2,
            text: '   1  api = cors(requireAuth(mux))',
          },
          {
            file: 'src/a.ts',
            name: 'b',
            role: 'caller',
            reason: '',
            startLine: 1,
            endLine: 2,
            text: '   1  changed file code',
          },
          {
            file: 'src/big.ts',
            name: 'c',
            role: 'caller',
            reason: '',
            startLine: 1,
            endLine: 2,
            text: 'x'.repeat(MAX_FACTS_SOURCE_CHARS),
          },
        ],
      },
    } as unknown as ReviewInput;
    const source = factsSource(withCode);
    expect(source.startsWith('src/routes.ts:')).toBe(true);
    expect(source).toContain('requireAuth');
    expect(source).not.toContain('changed file code');
    expect(source.length).toBeLessThanOrEqual(MAX_FACTS_SOURCE_CHARS);
  });

  it('logs the facts found and the order with them, and counts their spend', async () => {
    const { provider } = jevWith();
    const sources: string[] = [];
    const lines: string[] = [];
    await runDecisionShadow(
      {
        state,
        mode: 'shadow',
        decisions: provider,
        facts: {
          extract: (source) => {
            sources.push(source);
            return Promise.resolve({
              facts: { auth: 'requireAuth' },
              costUsd: 0.00003,
              latencyMs: 2,
            });
          },
        },
        log: (line) => lines.push(line),
      },
      {
        ...base,
        input: withDocs,
        items: [
          { file: 'src/a.ts', line: 1, problem: 'p1', quote: 'q1' },
          { file: 'src/a.ts', line: 2, problem: 'p2', quote: 'q2' },
        ],
      },
    );
    expect(sources).toHaveLength(1);
    expect(sources[0]).not.toContain('forged');
    expect(lines.join('\n')).toMatch(/facts=a jevf=\[\d,\d\];/u);
  });
});

describe('FR-DEC-15: order mode returns the order to show; shadow mode returns none', () => {
  const items = [
    { file: 'src/a.ts', line: 1, problem: 'p1', quote: 'q1' },
    { file: 'src/a.ts', line: 2, problem: 'p2', quote: 'q2' },
  ];
  const orderReply = JSON.stringify({
    model: JEV_MODEL,
    answers: {
      depth: { type: 'choice', choice: 'standard', probabilities: { standard: 0.7 } },
      item_1: { type: 'noul', noul: 0.1 },
      item_2: { type: 'noul', noul: 0.9 },
    },
    usage: { cost: 0.00002 },
  });
  const jev = createJevProvider({
    transport: () => Promise.resolve({ status: 200, body: orderReply }),
    model: JEV_MODEL,
    fallback: {},
    maxCostUsdPerPr: 1,
  });

  it('puts the likelier item first in order mode, and logs what was applied', async () => {
    const lines: string[] = [];
    const order = await runDecisionShadow(
      { state, mode: 'order', decisions: jev, log: (l) => lines.push(l) },
      { ...base, items },
    );
    expect(order).toEqual([2, 1]);
    expect(lines.join('\n')).toContain('applied=jev');
  });

  it('returns nothing in shadow mode, and nothing when Jev fell back to the rules', async () => {
    expect(
      await runDecisionShadow(
        { state, mode: 'shadow', decisions: jev, log: () => undefined },
        { ...base, items },
      ),
    ).toBeUndefined();
    const down = createJevProvider({
      transport: () => Promise.resolve({ status: 500, body: '' }),
      model: JEV_MODEL,
      fallback: {},
      maxCostUsdPerPr: 1,
    });
    expect(
      await runDecisionShadow(
        { state, mode: 'order', decisions: down, log: () => undefined },
        // Other items, so the answer cached by the call above is not replayed.
        { ...base, items: items.map((i) => ({ ...i, problem: `${i.problem} again` })) },
      ),
    ).toBeUndefined();
  });
});
