import { fenced, inline } from '@kawal/report';
import { analyzerOfKind, blocksScan } from '@kawal/core';
import type { Finding, ScanAnalyzerInfo } from '@kawal/core';
import type { ReviewComment } from '@kawal/github';
import type { ReportedFinding } from '@kawal/state';

import { plain, plural, tooLargeSentence } from './report.ts';
import type { TooLarge } from './report.ts';

/** At most this many inline comments per push (FR-APP-06); the rest are listed in the summary. */
export const MAX_INLINE = 50;

const MARKER = (fingerprint: string) => `<!-- kawal:finding:${fingerprint} -->`;
export const SUMMARY_MARKER = '<!-- kawal:summary -->';

const TIER_ICON = { block: '🔴', warn: '🟠', info: '🔵' } as const;

/** What to do on a pull request after a push's scan (FR-PR-06). */
export interface ReportPlan {
  /** Findings the push introduced, each with its inline comment. */
  readonly inline: readonly { fingerprint: string; comment: ReviewComment }[];
  /** Findings the push introduced that can't be commented inline: outside the diff, or over the cap. */
  readonly summaryOnly: readonly Finding[];
  /** Findings reported before and still there: nothing new is posted for them. */
  readonly stillOpen: readonly string[];
  /** Findings reported before that are gone: fixed. */
  readonly fixed: readonly { fingerprint: string; reported: ReportedFinding }[];
  /**
   * Advisories of a package that another advisory of the same package, at the same place, speaks for
   * in one inline comment. They are recorded like the others, so a later push can tell them fixed,
   * but they get no comment of their own and are not "could not be commented inline".
   */
  readonly grouped: readonly Finding[];
  /** I5: each grouped advisory's fingerprint, and the fingerprint of the finding whose comment speaks for it. */
  readonly groupedUnder: ReadonlyMap<string, string>;
  /** Findings reported before that are now also on the base branch: no longer this PR's, closed quietly. */
  readonly nowBaseline: readonly string[];
  /**
   * Findings reported before that are missing from this scan, but whose analyzer did not run in it
   * (failed, or skipped): they are not called fixed, and stay open as they were (V1).
   */
  readonly unchecked: readonly string[];
  /** Findings reported before that a maintainer has since ignored. */
  readonly nowIgnored: readonly { fingerprint: string; reported: ReportedFinding }[];
}

/**
 * Compares a push's findings with what Kawal reported on the pull request before, by
 * fingerprint. Only findings the pull request introduced (`new`) are commented on; findings that
 * were already on the base branch appear in the summary only.
 */
export function planReport(input: {
  readonly findings: readonly Finding[];
  readonly previous: ReadonlyMap<string, ReportedFinding>;
  /** Lines GitHub accepts comments on, per file (`commentableLines`). */
  readonly commentable: ReadonlyMap<string, readonly [number, number][]>;
  /** What this scan checked (`analyzers` of the result); undefined: assume everything ran. */
  readonly analyzers?: readonly ScanAnalyzerInfo[];
}): ReportPlan {
  const current = new Map(input.findings.map((f) => [f.fingerprint, f]));
  const introduced = sortForReport(input.findings.filter((f) => f.status === 'new'));
  const inline: { fingerprint: string; comment: ReviewComment }[] = [];
  const summaryOnly: Finding[] = [];
  const grouped: Finding[] = [];
  const stillOpen: string[] = [];
  // The comment that speaks for each package at each place: its position in `inline` (or -1 when it
  // was posted on an earlier push), the finding, and the advisories it also covers.
  const speaker = new Map<string, { at: number; finding: Finding; also: Finding[] }>();
  // Groups an earlier push already spoke for: an open finding of one of them without a comment of
  // its own is grouped under it, not forgotten.
  const spokenFor = new Set(
    introduced.flatMap((finding) => {
      const key = groupKey(finding);
      return key !== undefined && input.previous.get(finding.fingerprint)?.commentId !== undefined
        ? [key]
        : [];
    }),
  );
  for (const finding of introduced) {
    const key = groupKey(finding);
    const covered = key === undefined ? undefined : speaker.get(key);
    if (covered !== undefined && !input.previous.has(finding.fingerprint)) {
      covered.also.push(finding);
      grouped.push(finding);
      continue;
    }
    const before = input.previous.get(finding.fingerprint);
    if (before !== undefined) {
      // V7: a finding that was only listed (over the cap on an earlier push) gets its comment now,
      // when there is room and the file is in the diff.
      const retry =
        before.commentId === undefined &&
        // I5: an advisory a comment already speaks for needs no comment of its own.
        before.groupCommentId === undefined &&
        inline.length < MAX_INLINE &&
        input.commentable.has(finding.location.file) &&
        (key === undefined || (covered === undefined && !spokenFor.has(key)));
      if (!retry) {
        stillOpen.push(finding.fingerprint);
        if (key !== undefined && covered === undefined) {
          speaker.set(key, { at: -1, finding, also: [] });
        }
        continue;
      }
    }
    const ranges = input.commentable.get(finding.location.file);
    if (ranges === undefined || inline.length >= MAX_INLINE) {
      summaryOnly.push(finding);
      continue;
    }
    const line = finding.location.startLine;
    const onDiff = ranges.some(([start, end]) => line >= start && line <= end);
    inline.push({
      fingerprint: finding.fingerprint,
      comment: {
        path: finding.location.file,
        ...(onDiff ? { line } : {}),
        body: inlineBody(finding, [], onDiff),
      },
    });
    if (key !== undefined) {
      speaker.set(key, { at: inline.length - 1, finding, also: [] });
    }
  }
  // A comment that speaks for more advisories says which, so none is a silent omission.
  const groupedUnder = new Map<string, string>();
  for (const { at, finding, also } of speaker.values()) {
    const entry = at < 0 ? undefined : inline[at];
    if (entry !== undefined && also.length > 0) {
      entry.comment = {
        ...entry.comment,
        body: inlineBody(finding, also, entry.comment.line !== undefined),
      };
    }
    for (const member of also) {
      groupedUnder.set(member.fingerprint, finding.fingerprint);
    }
  }
  const fixed: { fingerprint: string; reported: ReportedFinding }[] = [];
  const unchecked: string[] = [];
  const nowBaseline: string[] = [];
  const nowIgnored: { fingerprint: string; reported: ReportedFinding }[] = [];
  for (const [fingerprint, reported] of input.previous) {
    const now = current.get(fingerprint);
    if (now === undefined) {
      // V1: missing is fixed only when the analyzer that finds this kind ran in this scan.
      if (analyzerRan(input.analyzers, reported.body)) {
        fixed.push({ fingerprint, reported });
      } else {
        unchecked.push(fingerprint);
      }
    } else if (now.status === 'ignored') {
      nowIgnored.push({ fingerprint, reported });
    } else if (now.status !== 'new') {
      nowBaseline.push(fingerprint);
    }
  }
  return {
    inline,
    summaryOnly,
    grouped,
    groupedUnder,
    stillOpen,
    fixed,
    unchecked,
    nowBaseline,
    nowIgnored,
  };
}

/** The kind of a finding from the footer of the comment that reported it. */
function reportedKind(body: string): string | undefined {
  return /<sub>Kawal · ([a-z_]+) · ID /.exec(body)?.[1];
}

/**
 * Whether a finding missing from a scan may be called fixed (V1): the analyzer that finds its kind
 * ran. A kind with no single analyzer (or an unreadable comment) needs every analyzer to have run.
 * An analyzer that is not listed has nothing to run here (such as the access checks in a project
 * without routes). The dependency check skipped because no manifest changed counts as run: the
 * change no longer touches a manifest, so what it added there is gone.
 */
function analyzerRan(analyzers: readonly ScanAnalyzerInfo[] | undefined, body: string): boolean {
  if (analyzers === undefined) {
    return true;
  }
  const kind = reportedKind(body);
  const id = kind === undefined ? undefined : analyzerOfKind(kind);
  const ok = (info: ScanAnalyzerInfo): boolean =>
    info.status === 'ran' ||
    (info.id === 'dependencies' && info.reason?.startsWith('no manifest or lockfile') === true);
  if (id === undefined) {
    return analyzers.every(ok);
  }
  const info = analyzers.find((candidate) => candidate.id === id);
  return info === undefined || ok(info);
}

/**
 * An inline comment on a finding. It names the finding, its tier and risk, and where; for a
 * secret, only its type and place, never the line holding it (FR-SEC-02).
 */
export function inlineBody(
  finding: Finding,
  also: readonly Finding[] = [],
  /** The comment sits on the finding's own line in the diff, so a suggested change can replace it. */
  onLine = false,
): string {
  const where =
    finding.location.endLine > finding.location.startLine
      ? `lines ${String(finding.location.startLine)}–${String(finding.location.endLine)}`
      : `line ${String(finding.location.startLine)}`;
  const evidence = finding.evidence[0];
  const fixedIn = (evidence.data as { fixedIn?: unknown } | undefined)?.fixedIn;
  const cwe = finding.cwe ?? [];
  const details = [
    cwe.length === 0 ? undefined : plain(cwe.join(', ')),
    evidence.ruleId === undefined ? undefined : `rule ${plain(evidence.ruleId)}`,
    Array.isArray(fixedIn) && fixedIn.length > 0
      ? `fixed in ${plain(fixedIn.map(String).join(', '))}`
      : undefined,
  ].filter((part) => part !== undefined);
  return [
    MARKER(finding.fingerprint),
    `${TIER_ICON[finding.tier]} **${finding.tier} · risk ${String(finding.scores.risk)}**: ${plain(finding.title)}`,
    '',
    `${plain(where)} · ${details.join(' · ')}`,
    ...(also.length === 0
      ? []
      : [
          '',
          `➕ **${moreAdvisories(also.length)}** for ${plain(packageLabel(finding))} at this line (the summary lists each): ${also.map((f) => plain(f.evidence[0].ruleId ?? f.id)).join(', ')}`,
        ]),
    ...suggestionBlock(finding, onLine),
    '',
    '<details><summary>Why, and how to fix</summary>',
    '',
    explanationBody(finding),
    '',
    '</details>',
    '<details><summary>Not a real problem?</summary>',
    '',
    `Reply \`false positive: <reason>\`, \`won't fix: <reason>\`, or \`used in tests: <reason>\`, or tick its box in Kawal's summary comment. Run \`/kawal unignore ${finding.id}\` to undo (or unresolve this conversation, on the pull request where it was ignored). This needs write access, and a pull request's author can't clear a blocking finding in it.`,
    '',
    '</details>',
    '',
    `<sub>Kawal · ${finding.kind} · ID \`${finding.id}\`</sub>`,
  ].join('\n');
}

/** Finding kinds that come from Kawal's own code rules, the only ones that carry a suggested fix. */
const SUGGESTING_KINDS: ReadonlySet<string> = new Set(['taint', 'iac', 'bug']);

/**
 * A GitHub "suggested change" for a code finding whose rule has a mechanical fix (FR-UX-12): one
 * click for a person to apply; Kawal never commits. The text replaces the whole line the comment
 * sits on, so it is only offered for a one-line finding commented on that line. It is repository
 * text (hostile): it goes in a fence longer than any run of backticks in it, so it can't end the
 * fence, and it is never put in prose. Secrets and anything but a code rule's finding get none.
 */
export function suggestionBlock(finding: Finding, onLine: boolean): string[] {
  const text = finding.suggestedFix;
  if (
    text === undefined ||
    !onLine ||
    !SUGGESTING_KINDS.has(finding.kind) ||
    finding.location.endLine !== finding.location.startLine ||
    text.length > MAX_SUGGESTION ||
    /[\r\n\0]/.test(text) ||
    // Checked here too, not only in the scan VM (which reads hostile code): a "kawal" line could
    // otherwise forge the marker `reportedKind` reads.
    /kawal/i.test(text)
  ) {
    return [];
  }
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return ['', 'Suggested change (check it before applying):', `${fence}suggestion`, text, fence];
}

/** Longest suggested line (the schema's cap too); a longer one is not shown. */
const MAX_SUGGESTION = 500;

/**
 * What a `why?` reply gets: why the finding was flagged, how its risk was scored, and what to do,
 * from the finding itself (deterministic; no source line is quoted, so a secret never appears).
 */
export function explanationBody(finding: Finding): string {
  const evidence = finding.evidence[0];
  const data = evidence.data as { package?: unknown; version?: unknown; fixedIn?: unknown };
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const lines: string[] = [`**Why Kawal flagged \`${finding.id}\`**`, ''];
  if (finding.kind === 'dep_cve') {
    const advisories = (finding.advisories ?? []).filter((id) => /^[A-Za-z0-9.:_-]+$/.test(id));
    lines.push(
      `${plain(text(data.package) || 'This package')} ${plain(text(data.version))} is affected by a known vulnerability: ${advisories.map((id) => `[${id}](https://osv.dev/vulnerability/${id})`).join(', ') || 'see the advisory'}.`,
      Array.isArray(data.fixedIn) && data.fixedIn.length > 0
        ? `Upgrade to ${plain(data.fixedIn.map(String).join(' or '))} or later.`
        : 'No fixed version is listed yet; consider a replacement or a mitigation.',
    );
    // How it got into the project, from the lockfile.
    const how = evidence.data as { via?: unknown; scope?: unknown } | undefined;
    if (Array.isArray(how?.via) && how.via.length > 1) {
      lines.push(
        '',
        `Pulled in by ${plain(how.via.map(String).join(' → '))}${how.scope === 'dev' ? ', as a development dependency' : ''}.`,
      );
    }
    if (how?.scope === 'dev') {
      lines.push(
        '',
        'Only development dependencies lead to it, so it is not part of what ships; its risk is scored down.',
      );
    }
  } else if (finding.kind === 'secret') {
    lines.push(
      `A value that looks like a credential (${plain(evidence.ruleId ?? 'secret')}) is written in the code, where anyone who can read the repository can use it.`,
      'Move it to a secret store or an environment variable, and rotate it: it is already in the history.',
    );
  } else {
    const source = finding.path?.find((step) => step.role === 'source')?.location;
    lines.push(
      source === undefined
        ? `The code matches rule ${plain(evidence.ruleId ?? finding.kind)}.`
        : `Data from ${plain(source.file)} line ${String(source.startLine)} reaches line ${String(finding.location.startLine)} without passing a check Kawal recognizes (rule ${plain(evidence.ruleId ?? finding.kind)}).`,
    );
  }
  // What the rule says is wrong, and how to fix it (code rules carry their own explanation).
  const message = (evidence.data as { message?: unknown } | undefined)?.message;
  if (typeof message === 'string' && message !== '' && finding.kind !== 'dep_cve') {
    lines.push('', plain(message));
  }
  // How the code is reached from a route, when the call graph found one.
  const reached = finding.evidence.find(
    (item) => item.ruleId === 'reachability.route' || item.ruleId === 'reachability.dependency',
  )?.data as
    | {
        routes?: { route?: unknown; guards?: unknown; chain?: unknown }[];
        calls?: { symbol?: unknown; file?: unknown; line?: unknown }[];
      }
    | undefined;
  const used = reached?.calls?.[0];
  if (typeof used?.symbol === 'string' && typeof used.file === 'string') {
    lines.push(
      '',
      `The application calls the affected function ${plain(used.symbol)} in ${plain(used.file)} line ${String(used.line)}.`,
    );
  }
  const first = reached?.routes?.[0];
  if (typeof first?.route === 'string' && Array.isArray(first.chain)) {
    const guards =
      Array.isArray(first.guards) && first.guards.length > 0
        ? ` (guarded by ${plain(first.guards.map(String).join(', '))})`
        : ' (no guard)';
    lines.push(
      '',
      `Reached from ${plain(first.route)}${guards} through ${plain(first.chain.map(String).join(' → '))}.`,
    );
  }
  const cwe = (finding.cwe ?? []).flatMap((id) => {
    const n = /^CWE-([0-9]+)$/.exec(id)?.[1];
    return n === undefined ? [] : [`[${id}](https://cwe.mitre.org/data/definitions/${n}.html)`];
  });
  if (cwe.length > 0) {
    lines.push('', `Weakness: ${cwe.join(', ')}.`);
  }
  const terms = Object.entries(finding.scores.inputs)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    .map(([name, value]) => `${plain(name)} ${value >= 0 ? '+' : ''}${String(value)}`);
  lines.push(
    '',
    `Risk ${String(finding.scores.risk)} (${finding.tier})${terms.length === 0 ? '' : `: ${terms.join(', ')}`}.`,
  );
  return lines.join('\n');
}

/** Kawal's reply when someone resolves a thread whose finding still blocks. */
export function stillBlockingReply(): string {
  return "This finding still blocks, so Kawal reopened the conversation. Push a fix, or reply `false positive: <reason>` (also `won't fix:` or `used in tests:`) if it isn't a real problem; someone other than the pull request's author has to.";
}

/**
 * The reason words that ignore a finding when a reply in its thread starts with one, as in GitHub's
 * own code scanning: `false positive`, `won't fix`, `used in tests`.
 */
export function parseReply(
  body: string,
): { readonly kind: 'ignore'; readonly reason: string } | { readonly kind: 'explain' } | undefined {
  const first = body.trimStart().split(/\r?\n/, 1)[0]?.trim() ?? '';
  // Any question starting with "why" (an explanation is harmless, so the match can be loose).
  if (/^(?:why\b.*\?|why|explain)$/i.test(first)) {
    return { kind: 'explain' };
  }
  const match = /^(false positive|won['’]?t fix|used in tests)\s*[:\-–—]\s*(\S.{2,})$/i.exec(first);
  if (match === null) {
    return undefined;
  }
  const category = (match[1] ?? '').toLowerCase().replace(/won['’]?t/, "won't");
  return { kind: 'ignore', reason: `${category}: ${(match[2] ?? '').trim()}`.slice(0, 500) };
}

/** An inline comment marked fixed, keeping what it said. */
export function fixedBody(body: string, headSha: string): string {
  const [marker = '', ...rest] = body.split('\n');
  return [marker, `✅ **Fixed in ${headSha.slice(0, 7)}.**`, '', ...rest].join('\n');
}

/** An inline comment marked ignored, with who and why (FR-PR-10), keeping what it said. */
export function ignoredBody(body: string, author: string, reason: string): string {
  const [marker = '', ...rest] = body.split('\n');
  return [marker, `🙈 **Ignored by @${plain(author)}:** ${plain(reason)}`, '', ...rest].join('\n');
}

/**
 * I5: a grouped comment after some of its advisories were fixed or ignored: it keeps what it said,
 * with the "N more advisories" line replaced by the advisories that are still open and those that
 * are closed. The comment is marked fixed or ignored as a whole only when none is left open.
 */
export function groupedCommentBody(
  body: string,
  open: readonly string[],
  closed: readonly string[],
): string {
  const line =
    open.length === 0
      ? `➕ **All ${String(closed.length)} advisories closed** at this line: ${closed.map(plain).join(', ')}.`
      : `➕ **Still open: ${String(open.length)} of ${String(open.length + closed.length)} advisories** at this line: ${open.map(plain).join(', ')}${closed.length === 0 ? '' : `. Closed since: ${closed.map(plain).join(', ')}.`}`;
  const lines = body.split('\n');
  const at = lines.findIndex((l) => l.startsWith('➕ **'));
  if (at >= 0) {
    return lines.map((l, i) => (i === at ? line : l)).join('\n');
  }
  // The comment never named its group (an older one): put the line under the headline.
  const [marker = '', headline = '', ...rest] = lines;
  return [marker, headline, '', line, ...rest].join('\n');
}

/** Advisories of one package at one place share a comment (and a fold in the summary). */
function groupKey(finding: Finding): string | undefined {
  if (finding.kind !== 'dep_cve') {
    return undefined;
  }
  const data = finding.evidence[0].data as { package?: unknown; version?: unknown } | undefined;
  return typeof data?.package === 'string'
    ? `${finding.location.file}:${String(finding.location.startLine)}:${data.package}@${String(data.version)}`
    : undefined;
}

/** `1 more advisory`, `3 more advisories`. */
const moreAdvisories = (n: number): string =>
  `${String(n)} more ${n === 1 ? 'advisory' : 'advisories'}`;

/** `lodash 4.17.15`, from the evidence of a dependency finding. */
function packageLabel(finding: Finding): string {
  const data = finding.evidence[0].data as { package?: unknown; version?: unknown } | undefined;
  return typeof data?.package === 'string'
    ? `${data.package}${typeof data.version === 'string' ? ` ${data.version}` : ''}`
    : finding.title;
}

/** The pull request's summary comment (FR-PR-07), replaced on every push. */
export function summaryBody(input: {
  readonly findings: readonly Finding[];
  readonly blocked: boolean;
  /** IDs of analyzers that failed (`failedAnalyzers`): the scan is incomplete when not blocked. */
  readonly failedChecks?: readonly string[];
  /** Changed source files too large to analyze (`tooLargeFiles`): the scan is incomplete too. */
  readonly tooLarge?: TooLarge;
  /** True for a change scan: only new findings count as blocking (D3). */
  readonly changeScan?: boolean;
  readonly fixedThisPush: number;
  readonly headSha: string;
  readonly notInline: readonly Finding[];
  /**
   * How many findings reported on an earlier push are missing from this scan but were not looked
   * for (their analyzer failed or was skipped): they stay open, and the summary says so (V1).
   */
  readonly unchecked?: number;
  /** The status line (FR-RPT-04) and the copy-paste review report (FR-RPT-01), when there are any. */
  readonly status?: string;
  readonly review?: string;
  /**
   * The AI part of the review (`renderAiSection`), shown in the open above the report marker, so
   * a reader sees it without the copy-paste report. It holds no checkbox lines.
   */
  readonly aiSection?: string;
  /** How many items the AI review reported; undefined when it did not run for this pull request. */
  readonly aiItems?: number;
  /** True when the AI review stopped early: the items are only those found so far. */
  readonly aiPartial?: boolean;
}): string {
  const introduced = sortForReport(input.findings.filter((f) => f.status === 'new'));
  const ignored = sortForReport(input.findings.filter((f) => f.status === 'ignored'));
  const existing = sortForReport(
    input.findings.filter((f) => f.status !== 'new' && f.status !== 'ignored'),
  );
  const blocking = input.findings.filter((f) => blocksScan(f, input.changeScan ?? false)).length;
  const tooLargeText =
    input.tooLarge !== undefined && input.tooLarge.count > 0
      ? `${(input.failedChecks?.length ?? 0) > 0 ? '. Also, ' : ''}${tooLargeSentence(input.tooLarge)}`
      : '';
  const verdict = input.blocked
    ? `❌ **${plural(blocking, 'blocking finding')}** from static analysis`
    : (input.failedChecks?.length ?? 0) > 0
      ? `⚠️ **Static analysis did not finish** (${(input.failedChecks ?? []).map((id) => plain(id)).join(', ')} failed): findings may be missing. Re-run the check to try again${tooLargeText}`
      : tooLargeText !== ''
        ? `⚠️ **Scan incomplete**: ${tooLargeText}. Findings in ${input.tooLarge?.count === 1 ? 'it' : 'them'} may be missing`
        : '✅ **Nothing blocking** from static analysis';
  // The AI line sits next to the verdict, so a green verdict cannot hide what the AI found.
  const aiLine =
    input.aiItems === undefined
      ? []
      : [
          input.aiItems > 0
            ? `🤖 **${plural(input.aiItems, 'item')} to check${input.aiPartial === true ? ' so far' : ''}** from the AI review${input.aiPartial === true ? ' (it stopped early, so this list is partial)' : ''}: suspicions, they never block a merge`
            : '🤖 The AI review reported nothing in the files it read',
        ];
  const section = (title: string, list: readonly Finding[], checked: boolean, folded: boolean) => {
    if (list.length === 0) {
      return [];
    }
    // Advisories of one package are one line with the rest folded under it; each keeps its own box.
    const entries: { head: Finding; rest: Finding[] }[] = [];
    const byKey = new Map<string, { head: Finding; rest: Finding[] }>();
    for (const finding of list) {
      const key = groupKey(finding);
      const entry = key === undefined ? undefined : byKey.get(key);
      if (entry === undefined) {
        const created = { head: finding, rest: [] };
        entries.push(created);
        if (key !== undefined) {
          byKey.set(key, created);
        }
      } else {
        entry.rest.push(finding);
      }
    }
    const shown = entries.slice(0, MAX_LISTED);
    const lines = shown.flatMap(({ head, rest }) => [
      checkboxLine(head, checked),
      ...(rest.length === 0
        ? []
        : [
            '',
            `<details><summary>${moreAdvisories(rest.length)} for ${inline(packageLabel(head), 120)}</summary>`,
            '',
            ...rest.map((finding) => checkboxLine(finding, checked)),
            '',
            '</details>',
            '',
          ]),
    ]);
    const hidden = list.length - shown.reduce((n, entry) => n + 1 + entry.rest.length, 0);
    const more = hidden > 0 ? [`- … and ${String(hidden)} more in the Kawal check.`] : [];
    const heading = `${title} (${String(list.length)})`;
    return folded
      ? ['', `<details><summary>${heading}</summary>`, '', ...lines, ...more, '', '</details>']
      : ['', `**${heading}**`, '', ...lines, ...more];
  };
  const upper = [
    SUMMARY_MARKER,
    '### Kawal',
    ...(input.status === undefined ? [] : ['', input.status]),
    '',
    ...(input.blocked ? ['> [!CAUTION]', `> ${verdict}`] : [verdict]),
    ...aiLine.flatMap((line) => ['', line]),
    '',
    `🛡️ ${plural(introduced.length, 'finding')} introduced by this pull request · ${String(input.fixedThisPush)} fixed by the latest push · ${String(existing.length)} already on the base branch${ignored.length === 0 ? '' : ` · ${String(ignored.length)} ignored`}`,
    ...(introduced.length === 0
      ? ['', 'Static analysis found nothing new in this pull request.']
      : []),
    ...section('Introduced by this pull request', introduced, false, false),
    ...section('Already on the base branch', existing, false, existing.length > 10),
    ...section('Ignored', ignored, true, true),
    ...(input.notInline.length === 0
      ? []
      : [
          '',
          `${plural(input.notInline.length, 'finding')} could not be commented inline (outside the diff, or over the limit of ${String(MAX_INLINE)} per push). By ID: ${notInlineIds(input.notInline)}.`,
        ]),
    ...(input.unchecked === undefined || input.unchecked === 0
      ? []
      : [
          '',
          `⚠️ ${plural(input.unchecked, 'finding')} reported earlier could not be re-checked in this scan (an analyzer failed or was skipped), so ${input.unchecked === 1 ? 'it stays' : 'they stay'} open.`,
        ]),
    ...(input.aiSection === undefined
      ? []
      : // In the open, not folded: GitHub renders a callout only at the top level, not inside <details>.
        ['', input.aiSection]),
  ];
  const lower = [
    '',
    `<sub>Tick a box to mark a finding as not a real problem; untick it to undo. This needs write access, and a pull request's author can't clear a blocking finding in it. Updated for ${input.headSha.slice(0, 7)}.</sub>`,
  ];
  // B15: the comment must stay under GitHub's limit. The copy-paste report is what gives way, and
  // it is cut on a line boundary and re-fenced, so no code fence or <details> is left open.
  const room = COMMENT_LIMIT - [...upper, ...lower].join('\n').length - 1;
  return [
    ...upper,
    ...(input.review === undefined ? [] : reportBlock(input.review, room)),
    ...lower,
  ].join('\n');
}

/** GitHub's comment limit is 65,536 characters; this leaves a margin. */
export const COMMENT_LIMIT = 65_000;

/** The IDs of findings that got no inline comment, at most `MAX_IDS`; the rest are counted. */
const MAX_IDS = 150;
function notInlineIds(findings: readonly Finding[]): string {
  const ids = findings.slice(0, MAX_IDS).map((f) => `\`${plain(f.id)}\``);
  const more = findings.length - ids.length;
  return `${ids.join(', ')}${more > 0 ? ` and ${String(more)} more in the Kawal check` : ''}`;
}

/**
 * The copy-paste report in its folded block, cut to fit `room` characters (with a note) when it
 * is longer, or left out when even a little of it doesn't fit.
 */
function reportBlock(review: string, room: number): string[] {
  const block = (text: string): string[] => [
    '',
    REPORT_MARKER,
    '<details><summary>📋 Copy full report for your AI assistant</summary>',
    '',
    fenced(text),
    '',
    '</details>',
  ];
  const size = (lines: readonly string[]) => lines.join('\n').length + 1;
  if (size(block(review)) <= room) {
    return block(review);
  }
  const note =
    "… (the report was cut to fit GitHub's comment limit; run `kawal scan --base` locally for all of it)";
  let keep = review.length;
  // Each round drops at least a tenth: a handful of rounds, whatever the length.
  while (keep > 200) {
    const cut = review.slice(0, keep);
    const text = `${cut.slice(0, Math.max(0, cut.lastIndexOf('\n')))}\n${note}`;
    if (size(block(text)) <= room) {
      return block(text);
    }
    keep = Math.floor(keep * 0.9);
  }
  return [];
}

/**
 * Everything after this marker is the copy-paste report, which holds text from the repository. The
 * checkbox readers stop here, so nothing in it can act as a checkbox even if it looks like one.
 */
const REPORT_MARKER = '<!-- kawal:report -->';

/** At most this many findings per summary section; the check lists them all. */
const MAX_LISTED = 50;

const CHECKBOX_MARKER = (fingerprint: string) => `<!-- kawal:ignore:${fingerprint} -->`;

/** One finding as a task-list line: ticking it marks the finding as not a real problem. */
function checkboxLine(finding: Finding, checked: boolean): string {
  return `- [${checked ? 'x' : ' '}] ${TIER_ICON[finding.tier]} **${finding.tier} · ${String(finding.scores.risk)}** ${plain(finding.title).slice(0, 200)} · ${plain(finding.location.file)}:${String(finding.location.startLine)} · ${plain(finding.id)} ${CHECKBOX_MARKER(finding.fingerprint)}`;
}

/**
 * The checkboxes of a summary comment, by fingerprint: ticked or not. Only lines Kawal wrote
 * count (they carry its marker); anything else someone types in is ignored.
 */
export function summaryChecks(body: string): Map<string, boolean> {
  const checks = new Map<string, boolean>();
  const at = body.indexOf(REPORT_MARKER);
  for (const line of (at < 0 ? body : body.slice(0, at)).split(/\r?\n/)) {
    const match = /^\s*[-*] \[( |x|X)\] .*<!-- kawal:ignore:([0-9a-f]{64}) -->\s*$/.exec(line);
    if (match?.[2] !== undefined) {
      checks.set(match[2], match[1] !== ' ');
    }
  }
  return checks;
}

/** The summary with the given checkboxes set (to undo a tick that wasn't allowed). */
export function withChecks(body: string, checks: ReadonlyMap<string, boolean>): string {
  const at = body.indexOf(REPORT_MARKER);
  const head = at < 0 ? body : body.slice(0, at);
  const changed = head
    .split('\n')
    .map((line) => {
      const fingerprint = /<!-- kawal:ignore:([0-9a-f]{64}) -->\s*$/.exec(line)?.[1];
      const checked = fingerprint === undefined ? undefined : checks.get(fingerprint);
      return checked === undefined
        ? line
        : line.replace(/^(\s*[-*] )\[( |x|X)\]/, `$1[${checked ? 'x' : ' '}]`);
    })
    .join('\n');
  return at < 0 ? changed : changed + body.slice(at);
}

function sortForReport(findings: readonly Finding[]): Finding[] {
  const order = { block: 0, warn: 1, info: 2 } as const;
  return findings.toSorted(
    (a, b) =>
      order[a.tier] - order[b.tier] ||
      b.scores.risk - a.scores.risk ||
      (a.fingerprint < b.fingerprint ? -1 : 1),
  );
}
