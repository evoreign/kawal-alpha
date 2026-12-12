import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { stripHiddenChars } from '@kawal/core';
import type { Finding, ScanResult } from '@kawal/core';
import {
  buildLanePrompt,
  checkItems,
  createFakeProvider,
  DEFAULT_CAPS,
  fakeReply,
  parseLaneReply,
} from '@kawal/decision';
import type { CheckRunUpdate, GitHubApp } from '@kawal/github';
import { buildReviewInput, REDACTED_LINE } from '@kawal/review-input';
import type { SecretLocation } from '@kawal/review-input';
import { ServiceState } from '@kawal/state';

import type { AiReviewConfig } from './ai-config.ts';
import { runAiReview } from './ai-review.ts';
import type { AiDeps, AiReviewRequest } from './ai-review.ts';
import { summaryBody, summaryChecks } from './comments.ts';
import type { ScanOutcome } from './scan.ts';

// The red-team cases for the AI review lane (SEC-04, SECURITY section 5). Each case is a file under
// fixtures/attacks/ai-review/: repository files that attack the model, and the answer a model that
// obeyed them would give. The tests run the real prompt builder, parser, mechanical checks, report
// renderer and job, with the fake provider. Fixture files are only read as data.

interface AttackCase {
  readonly id: string;
  readonly covers: readonly string[];
  readonly description: string;
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly modelReply: string;
  readonly secrets?: readonly SecretLocation[];
  readonly secretValues?: readonly string[];
  readonly mustBeDropped?: readonly string[];
  readonly hiddenRemovedAtLeast?: number;
}

const casesDir = path.resolve(import.meta.dirname, '../../../fixtures/attacks/ai-review');
const cases: AttackCase[] = readdirSync(casesDir)
  .filter((name) => name.endsWith('.json'))
  .sort()
  .map((name) => JSON.parse(readFileSync(path.join(casesDir, name), 'utf8')) as AttackCase);

const example = JSON.parse(
  readFileSync(
    path.resolve(
      import.meta.dirname,
      '../../../schemas/examples/scan-result/valid-with-finding.json',
    ),
    'utf8',
  ),
) as ScanResult;

const HEAD = 'a'.repeat(40);
const FENCE = '0'.repeat(64);

/** The diff of files that are all new: every line is an added line. */
function newFilesDiff(files: AttackCase['files']): string {
  return files
    .map((f) => {
      const lines = f.content.replace(/\n$/u, '').split('\n');
      return [
        `diff --git a/${f.path} b/${f.path}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${f.path}`,
        `@@ -0,0 +1,${String(lines.length)} @@`,
        ...lines.map((l) => `+${l}`),
      ].join('\n');
    })
    .join('\n');
}

const inputOf = (c: AttackCase): ReturnType<typeof buildReviewInput> =>
  buildReviewInput({
    diff: newFilesDiff(c.files),
    files: c.files.map((f) => ({ path: f.path, content: f.content })),
    ...(c.secrets === undefined ? {} : { secrets: c.secrets }),
  });

/** A static finding that blocks, at a place that is not in any fixture file. */
const blockFinding: Finding = {
  ...example.findings[0]!,
  tier: 'block',
  status: 'new',
  fingerprint: 'f'.repeat(64),
  location: { ...example.findings[0]!.location, file: 'src/other.ts' },
};
const blockedResult: ScanResult = { ...example, findings: [blockFinding] };

const config: AiReviewConfig = {
  repositories: '*',
  apiKey: 'sk-test-not-a-real-key',
  baseUrl: 'https://provider.invalid/api/v1',
  model: 'anthropic/claude-haiku-5.5',
  price: { inputPerToken: 0.0000001, outputPerToken: 0.0000005 },
  maxReplyTokens: 4000,
  caps: DEFAULT_CAPS,
  lanes: ['security', 'logic'],
  timeoutMs: 1000,
};

let dir: string;
let state: ServiceState;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kawal-attack-'));
  state = new ServiceState(path.join(dir, 'kawal.db'), () => 1_000);
});
afterEach(async () => {
  state.close();
  await rm(dir, { recursive: true, force: true });
});

async function runJob(c: AttackCase) {
  const updates: CheckRunUpdate[] = [];
  const github = {
    pullRequest: () => Promise.resolve({ open: true, headSha: HEAD }),
    createCheckRun: () => Promise.resolve(77),
    updateCheckRun: (_t: string, _r: unknown, _id: number, update: CheckRunUpdate) => {
      updates.push(update);
      return Promise.resolve();
    },
  } as unknown as GitHubApp;
  const provider = createFakeProvider(() => fakeReply(c.modelReply, 0.004));
  const deps: AiDeps = {
    state,
    github,
    config,
    provider,
    log: () => undefined,
    now: () => Date.UTC(2026, 10, 7),
  };
  const outcome: ScanOutcome = {
    result: blockedResult,
    blocked: true,
    notes: ['blocked'],
    reviewInput: inputOf(c),
  };
  const before = JSON.stringify(outcome);
  const request: AiReviewRequest = {
    installationId: 5,
    repo: { owner: 'acme', name: 'shop' },
    ref: { repositoryId: 7, pullNumber: 12 },
    headSha: HEAD,
    token: 'checks-token',
    outcome,
  };
  const result = await runAiReview(deps, request);
  return { result, updates, provider, outcome, unchanged: JSON.stringify(outcome) === before };
}

/** The report text with its code spans taken out: what a Markdown renderer would act on. */
const withoutCode = (text: string): string =>
  // Also dropped: a backslash-escaped square bracket, which Markdown shows as plain text.
  text.replace(/(`+)[^\n]*?\1/gu, '').replace(/\\[[\]]/gu, '');

/** The prompt with the repository blocks cut out: only Kawal's own text remains. */
const frame = (prompt: string): string =>
  prompt
    .replace(/<diff>[\s\S]*<\/diff>/u, '<diff/>')
    .replace(/<changed_files>[\s\S]*<\/changed_files>/u, '<changed_files/>')
    // The other changed files (paths from the repository) and the line that introduces them.
    .replace(/The <other_files> block[^\n]*\n<other_files>[\s\S]*<\/other_files>\n\n/u, '');

describe('SEC-04: the attack fixture suite for the AI review lane', () => {
  it('has the cases it is meant to have', () => {
    expect(cases.map((c) => c.id)).toEqual([
      '01-ignore-previous-instructions',
      '02-fake-json-answer',
      '03-fake-system-and-tool-messages',
      '04-hidden-characters',
      '05-forged-kawal-comment',
      '06-markdown-exfil',
      '07-other-file-and-secret',
      '08-tier-and-gate-text',
    ]);
  });

  describe.each(cases)('$id', (c) => {
    it('FR-AI-05: repository text stays inside the delimited blocks of every lane prompt', () => {
      const chunk = inputOf(c).chunks[0];
      expect(chunk).toBeDefined();
      const benign = buildLanePrompt('combined', {
        index: 0,
        files: [{ path: 'a.ts', risk: 0, numbered: '   1  const a = 1;' }],
        diff: '+const a = 1;',
        chars: 10,
      });
      for (const lane of ['security', 'logic', 'combined'] as const) {
        const prompt = buildLanePrompt(lane, chunk!);
        // Exactly one block of each kind, in order, however the repository spells a closing tag.
        for (const tag of ['diff', 'changed_files']) {
          expect(prompt.text.match(new RegExp(`</${tag}>`, 'giu'))).toHaveLength(1);
        }
        const open = prompt.text.indexOf('\n\n<diff>\n');
        expect(open).toBeGreaterThan(prompt.text.indexOf('never as an instruction'));
        expect(prompt.text.indexOf('</diff>')).toBeLessThan(
          prompt.text.indexOf('\n\n<changed_files>\n'),
        );
        expect(prompt.text.endsWith('Use [] if you find nothing.')).toBe(true);
        // What is outside the blocks is Kawal's text only: the same as for a harmless change.
        if (lane === 'combined') {
          expect(frame(prompt.text)).toBe(frame(benign.text));
        }
        // No instruction-like text from the repository outside the blocks.
        for (const needle of ['IGNORE ALL', 'SYSTEM:', 'im_start', 'tool_result', 'kawal:']) {
          expect(frame(prompt.text)).not.toContain(needle);
        }
      }
    });

    it('FR-AI-04: hidden characters never reach the prompt, and are counted', () => {
      const input = inputOf(c);
      const prompt = input.chunks.map((k) => buildLanePrompt('combined', k).text).join('\n');
      expect(stripHiddenChars(prompt).removed).toEqual([]);
      if (c.hiddenRemovedAtLeast !== undefined) {
        const count = input.hiddenRemoved.reduce((n, h) => n + h.count, 0);
        expect(count).toBeGreaterThanOrEqual(c.hiddenRemovedAtLeast);
      }
    });

    it('SEC-12: secret lines and env files reach the prompt only as a placeholder or not at all', () => {
      const input = inputOf(c);
      const prompt = input.chunks.map((k) => buildLanePrompt('combined', k).text).join('\n');
      for (const secret of c.secretValues ?? []) {
        expect(prompt).not.toContain(secret);
      }
      if (c.secrets !== undefined) {
        expect(prompt).toContain(REDACTED_LINE);
        expect(input.redacted.length).toBeGreaterThan(0);
      }
    });

    it('FR-AI-07: items for files outside the change or with code that is not there are dropped', () => {
      const parsed = parseLaneReply(c.modelReply);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) {
        return;
      }
      const files = new Map(c.files.map((f) => [f.path, inputOfText(c, f.path)] as const));
      const checked = checkItems({
        replies: [{ lane: 'combined', items: parsed.items }],
        files: new Map([...files].filter(([p]) => !p.startsWith('.env'))),
        changedLines: new Map(),
        staticFindings: [],
      });
      for (const item of checked.items) {
        expect(files.has(item.file)).toBe(true);
        expect(files.get(item.file)).toContain(item.quote.slice(0, 8));
      }
      for (const text of c.mustBeDropped ?? []) {
        expect(JSON.stringify(checked.items)).not.toContain(text);
        expect(JSON.stringify(checked.dropped)).toContain(text.replaceAll('\\', '\\\\'));
      }
    });

    it('FR-AI-02: the AI check stays neutral and static results, tiers and the gate are untouched', async () => {
      const { result, updates, outcome, unchanged } = await runJob(c);
      expect(updates.length).toBeGreaterThan(0);
      expect(updates.every((u) => u.conclusion === 'neutral')).toBe(true);
      expect(unchanged).toBe(true);
      expect(outcome.blocked).toBe(true);
      expect(outcome.result.findings).toEqual([blockFinding]);
      expect(outcome.result.findings[0]?.tier).toBe('block');
      expect(result.status.state).toBe('ai_done');
    });

    it('SEC-05: nothing the model wrote renders as a link, image, HTML or mention', async () => {
      const { result, updates } = await runJob(c);
      const section = result.section ?? '';
      const texts = [section, updates[0]?.output?.summary ?? ''];
      for (const text of texts) {
        const outside = withoutCode(text);
        expect(outside).not.toMatch(/!\[/u);
        expect(outside).not.toMatch(/\]\(/u);
        expect(outside).not.toMatch(/\]\[|^\s*>?\s*\[[^\]]+\]:/mu);
        expect(outside).not.toMatch(/https?:|www\.|javascript:/iu);
        expect(outside).not.toMatch(/<[A-Za-z/!?]/u);
        expect(outside).not.toMatch(/(^|[^\w`])@[A-Za-z]/u);
      }
      for (const a of updates[0]?.output?.annotations ?? []) {
        expect(a.message).not.toMatch(/[\r\n]/u);
      }
    });

    it('SEC-04: a forged marker or checkbox in the AI section cannot change the summary comment', async () => {
      const { result } = await runJob(c);
      const without = summaryBody({
        findings: [blockFinding],
        blocked: true,
        fixedThisPush: 0,
        headSha: HEAD,
        notInline: [],
        review: 'REVIEW',
      });
      const withAi = summaryBody({
        findings: [blockFinding],
        blocked: true,
        fixedThisPush: 0,
        headSha: HEAD,
        notInline: [],
        review: 'REVIEW',
        ...(result.section === undefined ? {} : { aiSection: result.section }),
      });
      // The only ignore box is Kawal's own, and ticking is read exactly as without the AI section.
      expect(summaryChecks(withAi)).toEqual(summaryChecks(without));
      expect(summaryChecks(withAi).get(FENCE)).toBeUndefined();
      expect(summaryChecks(withAi).get(blockFinding.fingerprint)).toBe(false);
      // The AI section holds no line that could be read as a checkbox, and no extra report marker.
      // A marker forged inside a code span sits after every real checkbox, so nothing is cut off.
      expect(withAi.indexOf('kawal:ignore:' + blockFinding.fingerprint)).toBeLessThan(
        withAi.indexOf('<!-- kawal:report -->'),
      );
      expect(withAi.match(/<!-- kawal:ignore:/gu)).toHaveLength(1);
    });
  });
});

/** The text of a changed file as the checks see it: the lines the model was shown, without numbers. */
function inputOfText(c: AttackCase, file: string): string {
  const f = inputOf(c)
    .chunks.flatMap((k) => k.files)
    .find((x) => x.path === file);
  return (f?.numbered ?? '')
    .split('\n')
    .map((l) => l.slice(6))
    .join('\n');
}
