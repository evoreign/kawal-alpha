import { statusLine } from '@kawal/report';
import type { ReviewStatus } from '@kawal/report';
import { blocksScan } from '@kawal/core';
import type { Finding, ScanResult } from '@kawal/core';
import type { CheckAnnotation, CheckConclusion } from '@kawal/github';

import type { ScanOutcome } from './scan.ts';

/** At most this many findings are listed one by one in the check summary. */
const LISTED = 50;

const TIER_ORDER = { block: 0, warn: 1, info: 2 } as const;

/**
 * The IDs of the analyzers that ran and broke, so their findings are missing (sorted by ID, as the
 * result lists them). Only `failed` counts: a `skipped` analyzer could not run here by design, and
 * an absent list or an absent analyzer says nothing. One function for the check and the summary
 * comment, so they cannot disagree about whether a scan is incomplete.
 */
export function failedAnalyzers(analyzers: ScanResult['analyzers']): string[] {
  return (analyzers ?? []).filter((a) => a.status === 'failed').map((a) => a.id);
}

/** The changed source files too large to analyze: how many, and the paths to name. */
export interface TooLarge {
  readonly count: number;
  /** At most 5 paths, sorted, each through `plain()` (a path is chosen by the pull request's author). */
  readonly named: readonly string[];
}

/**
 * The files over the size limit that the code checks would have read (`notAnalyzed`, reason
 * `too-large`). Their absence from the analysis makes a scan incomplete, like a failed analyzer.
 * One function for the check and the summary comment.
 */
export function tooLargeFiles(notAnalyzed: ScanResult['notAnalyzed']): TooLarge {
  const count = notAnalyzed?.counts['too-large'] ?? 0;
  const named = (notAnalyzed?.files ?? [])
    .filter((file) => file.reason === 'too-large')
    .slice(0, 5)
    .map((file) => plain(file.path));
  return { count, named };
}

/** `2 source files are over 1,000,000 bytes and were not analyzed (a.js, b.js and 3 more)`. */
export function tooLargeSentence(large: TooLarge): string {
  const one = large.count === 1;
  const more = large.count - large.named.length;
  // No name to give (a path the result could not list): the count alone.
  const list =
    large.named.length === 0
      ? ''
      : ` (${large.named.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''})`;
  return `${plural(large.count, 'source file')} ${one ? 'is' : 'are'} over 1,000,000 bytes and ${one ? 'was' : 'were'} not analyzed${list}`;
}

/**
 * The check run for a finished scan: failure when the gate blocks; the `onError` conclusion when
 * nothing blocks but an analyzer failed or a source file was too large to analyze (the scan is
 * incomplete); else success. The summary lists
 * new findings first, by tier. A secret finding names its type and place only, never the secret
 * or the line holding it (FR-SEC-02).
 */
export function checkOutput(
  outcome: ScanOutcome,
  status: ReviewStatus = { state: 'ai_off' },
  onError: CheckConclusion = 'neutral',
): {
  conclusion: CheckConclusion;
  title: string;
  summary: string;
  annotations: CheckAnnotation[];
} {
  const { findings } = outcome.result;
  const count = (tier: Finding['tier']) => findings.filter((f) => f.tier === tier).length;
  const fresh = findings.filter((f) => f.status === 'new');
  // D3: only what this change introduces blocks; an existing block finding is listed, not counted.
  const blockingCount = findings.filter((f) =>
    blocksScan(f, outcome.result.delta !== undefined),
  ).length;
  const failed = failedAnalyzers(outcome.result.analyzers);
  const large = tooLargeFiles(outcome.result.notAnalyzed);
  const incomplete = !outcome.blocked && (failed.length > 0 || large.count > 0);
  const failedList = failed.map((id) => plain(id)).join(', ');
  const failedReasons = (outcome.result.analyzers ?? [])
    .filter((a) => a.status === 'failed' && a.reason !== undefined)
    .map((a) => `- ${plain(a.id)}: ${plain(a.reason ?? '')}`);
  const title = outcome.blocked
    ? `❌ ${plural(blockingCount, 'blocking finding')}`
    : incomplete
      ? `⚠️ Scan incomplete: ${[
          ...(failed.length > 0 ? [`${failed.map((id) => `${id} check`).join(', ')} failed`] : []),
          ...(large.count > 0
            ? [`${plural(large.count, 'source file')} too large to analyze`]
            : []),
        ].join(', ')}`
      : fresh.length === 0
        ? '✅ No new findings'
        : `✅ ${plural(fresh.length, 'new finding')}, none blocking`;
  const sorted = findings.toSorted(
    (a, b) =>
      Number(b.status === 'new') - Number(a.status === 'new') ||
      TIER_ORDER[a.tier] - TIER_ORDER[b.tier] ||
      b.scores.risk - a.scores.risk ||
      (a.fingerprint < b.fingerprint ? -1 : 1),
  );
  const rows = sorted
    .slice(0, LISTED)
    .map(
      (f) =>
        `| ${f.tier} | ${f.status === 'new' ? 'new' : f.status === 'ignored' ? 'ignored' : 'existing'} | ${String(f.scores.risk)} | ${cell(f.title)} | ${cell(f.location.file)}:${String(f.location.startLine)} | ${cell(f.id)} |`,
    );
  const lines = [
    statusLine(status),
    '',
    // A blocking finding gets a red callout: this is the one thing in the check that stops a merge.
    ...(outcome.blocked
      ? [
          '> [!CAUTION]',
          `> **${plural(blockingCount, 'blocking finding')}** from static analysis. This check fails until they are fixed or ignored.`,
          '',
        ]
      : []),
    // A failed check means findings may be missing: said before anything that reads like a pass.
    ...(failed.length > 0 || large.count > 0
      ? [
          '> [!WARNING]',
          ...(failed.length > 0
            ? [
                `> ${outcome.blocked ? 'Also, these' : 'Scan incomplete: these'} checks failed: **${failedList}**. Findings from them may be missing.${outcome.blocked ? '' : ' Re-run the check to try again.'}`,
                ...failedReasons.map((line) => `> ${line}`),
              ]
            : []),
          // A source file over the limit is not read: a finding in it would be missing, and
          // re-running does not change that.
          ...(large.count > 0
            ? [
                `> ${outcome.blocked || failed.length > 0 ? 'Also, ' : 'Scan incomplete: '}${tooLargeSentence(large)}. Findings in ${large.count === 1 ? 'it' : 'them'} may be missing.`,
              ]
            : []),
          '',
        ]
      : []),
    ...(findings.length === 0
      ? []
      : [
          `**${String(count('block'))} block (${String(blockingCount)} new) · ${String(count('warn'))} warn · ${String(count('info'))} info** in ${plural(outcome.result.files, 'changed file')} (${plural(fresh.length, 'new finding')}).`,
          '',
        ]),
    ...(rows.length === 0
      ? [`✅ Nothing found in ${plural(outcome.result.files, 'changed file')}.`]
      : [
          '| Tier | Status | Risk | Finding | Where | ID |',
          '| --- | --- | --- | --- | --- | --- |',
          ...rows,
          ...(sorted.length > LISTED
            ? [
                '',
                `… and ${String(sorted.length - LISTED)} more. Run \`kawal scan --base\` locally for the full list.`,
              ]
            : []),
        ]),
    ...notesSection(outcome.notes),
  ];
  return {
    conclusion: outcome.blocked ? 'failure' : incomplete ? onError : 'success',
    title,
    summary: lines.join('\n'),
    annotations: annotationsFor(findings),
  };
}

/**
 * One verdict per commit (V5): when the same head commit is open in other pull requests, the check
 * takes the stricter conclusion of them all and says so, so the commit doesn't show a pass on one
 * pull request and a failure on another.
 */
export function withSharedHead<
  T extends { conclusion: CheckConclusion; title: string; summary: string },
>(output: T, others: readonly { pullNumber: number; blocked: boolean }[]): T {
  if (others.length === 0) {
    return output;
  }
  const list = others.map((other) => `#${String(other.pullNumber)}`).join(', ');
  const worse = output.conclusion !== 'failure' && others.some((other) => other.blocked);
  const note = worse
    ? `> [!WARNING]\n> The same commit is also open in ${list}, where it has a blocking finding. A check belongs to the commit, so this check shows the stricter verdict.\n\n`
    : `The same commit is also open in ${list}; a check belongs to the commit, so the stricter verdict of them all is shown.\n\n`;
  return {
    ...output,
    conclusion: worse ? 'failure' : output.conclusion,
    title: worse ? `❌ Blocking in ${list} (same commit)` : output.title,
    summary: `${note}${output.summary}`,
  };
}

/** At most this many annotations per check run (five requests). */
const MAX_ANNOTATIONS = 250;

const LEVEL = { block: 'failure', warn: 'warning', info: 'notice' } as const;

/**
 * Findings that were already on the base branch, as annotations in the "Files changed" tab: seen
 * where they are, without a comment or a notification. New findings get inline comments instead.
 */
function annotationsFor(findings: readonly Finding[]): CheckAnnotation[] {
  return findings
    .filter((f) => f.status === 'baseline')
    .toSorted((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || b.scores.risk - a.scores.risk)
    .slice(0, MAX_ANNOTATIONS)
    .map((f) => ({
      path: f.location.file,
      startLine: f.location.startLine,
      endLine: f.location.endLine,
      level: LEVEL[f.tier],
      title: `🛡️ static · ${f.tier} · risk ${String(f.scores.risk)}: ${f.title}`.slice(0, 255),
      message: `Already on the base branch before this pull request (ID ${f.id}). If it isn't a real problem: /kawal ignore ${f.id} <reason>`,
    }));
}

/** The check run when Kawal couldn't finish: the configured conclusion and why. */
export function errorOutput(
  conclusion: CheckConclusion,
  reason: string,
): { conclusion: CheckConclusion; title: string; summary: string } {
  return {
    conclusion,
    title: 'Kawal could not finish this scan',
    summary: `Kawal could not finish this scan, so findings may be missing.\n\n${plain(reason)}`,
  };
}

/** What the scan didn't check, from the CLI's messages (the verdict line is left out). */
function notesSection(notes: readonly string[]): string[] {
  const shown = notes.filter((note) => !note.startsWith('gate '));
  return shown.length === 0
    ? []
    : ['', '**Notes**', '', ...shown.map((note) => `- ${plain(note)}`)];
}

export function plural(n: number, noun: string): string {
  return `${String(n)} ${noun}${n === 1 ? '' : 's'}`;
}

/** Text that can't break out of a Markdown table cell or render as HTML. */
function cell(text: string): string {
  return plain(text).slice(0, 200);
}

/**
 * Text from the repository or an advisory (file names, summaries) as plain text: every Markdown
 * character escaped, so it can't add links, images, or HTML to the check summary.
 */
export function plain(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, (c) => `\\${c}`).replace(/\s+/g, ' ');
}
