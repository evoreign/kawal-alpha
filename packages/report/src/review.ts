import { compareStrings } from '@kawal/core';
import type { Finding, ScanResult } from '@kawal/core';
import { reachedFrom } from '@kawal/facts-diff';

import { inline } from './markdown.ts';

/** The default size limit; a GitHub comment holds about 65,536 characters. */
export const DEFAULT_MAX_CHARS = 60_000;

export interface ReviewInput {
  readonly result: ScanResult;
  /** What was reviewed: `PR #12 "title"`, or `the working tree`. Hostile text; escaped here. */
  readonly label: string;
  /** From the injected clock, ISO 8601. */
  readonly generatedAt: string;
  /** The status line (see `statusLine`). */
  readonly status: string;
  readonly head?: string;
  readonly base?: { readonly ref: string; readonly sha?: string };
  readonly maxChars?: number;
}

export interface Review {
  readonly markdown: string;
  /** What was left out to fit the limit, in the order it was cut. Empty when nothing was. */
  readonly cut: readonly string[];
}

const ICON = { block: '🔴', warn: '🟠', info: '🟡' } as const;
const RANK = { block: 0, warn: 1, info: 2 } as const;

/**
 * The copy-paste review report for the developer's own AI assistant (FR-RPT-01): Markdown built from
 * the scan result by a template, with every repository-derived string escaped, no secret quoted, and
 * a size limit it keeps by dropping the least important parts first and saying so.
 *
 * Phase 1 has no AI items, so every finding is tagged `[static]`.
 */
export function renderReview(input: ReviewInput): Review {
  const max = input.maxChars ?? DEFAULT_MAX_CHARS;
  const cutOrder = [
    'repoMap',
    'infoFindings',
    'moreAreas',
    'dependencyChanges',
    'warnFindings',
  ] as const;
  const dropped = new Set<(typeof cutOrder)[number]>();
  let markdown = build(input, dropped);
  for (const step of cutOrder) {
    if (markdown.length <= max) {
      break;
    }
    dropped.add(step);
    markdown = build(input, dropped);
  }
  if (markdown.length > max) {
    // The head of the report is what matters; cut the tail and say so.
    markdown = `${markdown.slice(0, max - 80)}\n\n(report cut to fit the size limit)\n`;
  }
  const names: Record<(typeof cutOrder)[number], string> = {
    repoMap: 'repo map',
    infoFindings: 'info findings',
    moreAreas: 'areas beyond the top 5',
    dependencyChanges: 'dependency changes',
    warnFindings: 'warn findings',
  };
  return { markdown, cut: cutOrder.filter((step) => dropped.has(step)).map((s) => names[s]) };
}

type Dropped = ReadonlySet<
  'repoMap' | 'infoFindings' | 'moreAreas' | 'dependencyChanges' | 'warnFindings'
>;

function build(input: ReviewInput, dropped: Dropped): string {
  const { result } = input;
  const lines: string[] = [`# Kawal review: ${inline(input.label, 160)}`, input.status];
  const scope = [`${String(result.files)} files scanned`];
  if (input.head !== undefined) {
    scope.push(`head ${inline(input.head.slice(0, 7), 12)}`);
  }
  if (input.base !== undefined) {
    scope.push(
      `vs ${inline(input.base.ref, 80)}${input.base.sha === undefined ? '' : ` (${inline(input.base.sha.slice(0, 7), 12)})`}`,
    );
  }
  scope.push(`generated ${inline(input.generatedAt, 40)}`);
  const ruleset = result.analyzers?.find((a) => a.ruleset !== undefined)?.ruleset;
  if (ruleset !== undefined) {
    scope.push(`rules ${inline(ruleset, 40)}`);
  }
  lines.push(`Scope: ${scope.join(' · ')}`);
  if (input.head !== undefined) {
    lines.push(
      `If your branch has moved past ${inline(input.head.slice(0, 7), 12)}, this report is stale. Re-run Kawal.`,
    );
  }
  const sections = [
    findingsSection(input, dropped),
    structureSection(result),
    areasSection(result, dropped),
    dependencySection(result, dropped),
    repoMapSection(result, dropped),
    instructions(),
  ].filter((section): section is string => section !== undefined);
  return `${lines.join('\n')}\n\n${sections.join('\n\n')}\n`;
}

function findingsSection(input: ReviewInput, dropped: Dropped): string | undefined {
  const shown = input.result.findings
    .filter((f) => f.status !== 'ignored' && f.status !== 'resolved')
    .filter((f) => !(dropped.has('infoFindings') && f.tier === 'info'))
    .filter((f) => !(dropped.has('warnFindings') && f.tier === 'warn'))
    .toSorted(
      (a, b) =>
        RANK[a.tier] - RANK[b.tier] ||
        Number(b.status === 'new') - Number(a.status === 'new') ||
        b.scores.risk - a.scores.risk ||
        compareStrings(a.fingerprint, b.fingerprint),
    );
  if (shown.length === 0) {
    return undefined;
  }
  const graph = input.result.facts?.callGraph;
  const reached = graph === undefined ? undefined : reachedFrom(graph);
  const blocks = shown.map((finding, i) => findingBlock(finding, i + 1, input.result, reached));
  return `## Findings\n${blocks.join('\n\n')}`;
}

/** The function containing a finding, and the route that reaches it, from the call graph. */
function whereRoute(
  finding: Finding,
  result: ScanResult,
  reached: ReturnType<typeof reachedFrom> | undefined,
): { route: string; fn: string; callers: string[] } | undefined {
  const graph = result.facts?.callGraph;
  if (graph === undefined || reached === undefined) {
    return undefined;
  }
  const line = finding.location.startLine;
  const fn = graph.functions
    .filter((f) => f.file === finding.location.file && f.startLine <= line && line <= f.endLine)
    // The innermost function: the one that starts last.
    .toSorted((a, b) => b.startLine - a.startLine || compareStrings(a.id, b.id))[0];
  if (fn === undefined) {
    return undefined;
  }
  const entry = reached.get(fn.id);
  const names = new Map(graph.functions.map((f) => [f.id, f]));
  const callers = [
    ...new Set(graph.calls.filter((c) => c.to === fn.id && c.from !== fn.id).map((c) => c.from)),
  ]
    .map((id) => names.get(id))
    .filter((f) => f !== undefined)
    .map((f) => `${f.name} (${f.file}:${String(f.startLine)})`)
    .toSorted(compareStrings)
    .slice(0, 5);
  return {
    route: entry === undefined ? '' : `${entry.method} ${entry.path} → `,
    fn: fn.name,
    callers,
  };
}

function findingBlock(
  finding: Finding,
  index: number,
  result: ScanResult,
  reached: ReturnType<typeof reachedFrom> | undefined,
): string {
  const secret = finding.kind === 'secret';
  const data = finding.evidence[0].data;
  const text = (key: string): string | undefined => {
    const value = (data as Record<string, unknown> | undefined)?.[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const place = whereRoute(finding, result, reached);
  const out = [
    `### ${String(index)}. ${ICON[finding.tier]} ${inline(finding.title, 200)}  [static]${finding.status === 'new' ? '' : ' (already there before this change)'}`,
    `Where: ${inline(finding.location.file, 200)}:${String(finding.location.startLine)}${place === undefined ? '' : ` · ${inline(place.route + place.fn + '()', 200)}`}`,
  ];
  // A secret is described by its type and place only; nothing from the match is quoted (FR-SEC-02).
  const why = secret
    ? 'A secret is committed in the code. Rotate it, then remove it from the history.'
    : (text('message') ?? finding.title);
  out.push(`Why it matters: ${inline(why, 400)}`);
  const evidence: string[] = [];
  if (!secret) {
    const packageName = text('package');
    if (packageName !== undefined) {
      const dep = [text('version'), text('scope') === 'dev' ? 'development only' : undefined]
        .filter((part) => part !== undefined)
        .join(', ');
      evidence.push(`${inline(packageName, 100)} ${inline(dep, 100)}`.trim());
    }
    if (finding.path !== undefined && finding.path.length > 0) {
      evidence.push(
        finding.path
          .map(
            (step) =>
              `${inline(step.location.file, 120)}:${String(step.location.startLine)} (${step.role})`,
          )
          .join(' → '),
      );
    }
    if (finding.scores.reachability !== 'unknown') {
      evidence.push(`reachability: ${finding.scores.reachability}`);
    }
    if (finding.scores.kev === true) {
      evidence.push('listed in the CISA known-exploited catalog');
    }
  }
  if (evidence.length > 0) {
    out.push('Evidence:', ...evidence.map((line) => `- ${line}`));
  }
  const fixedIn: unknown = (data as { fixedIn?: unknown } | undefined)?.fixedIn;
  const versions = Array.isArray(fixedIn)
    ? fixedIn.filter((v): v is string => typeof v === 'string')
    : [];
  const [firstFixed, ...otherFixed] = versions;
  if (!secret && firstFixed !== undefined) {
    const others = otherFixed.slice(0, 3).map((v) => inline(v, 40));
    out.push(
      `Fix direction: upgrade ${inline(text('package') ?? 'the package', 100)} to ${inline(firstFixed, 60)} or later${
        others.length > 0 ? ` (other fixed lines: ${others.join(', ')})` : ''
      }.`,
    );
  }
  if (place !== undefined && place.callers.length > 0) {
    out.push(`Blast radius: called from ${place.callers.map((c) => inline(c, 120)).join(', ')}`);
  }
  out.push(
    `Finding ID: ${inline(finding.id, 100)} (reply \`false positive: <reason>\` on the PR to teach Kawal)`,
  );
  return out.join('\n');
}

function structureSection(result: ScanResult): string | undefined {
  const entries = result.facts?.diff?.entries ?? [];
  if (entries.length === 0) {
    return undefined;
  }
  const more = result.facts?.diff?.truncated === true ? '\n- (more changes not listed)' : '';
  return `## What changed structurally (facts diff)\n${entries
    .filter((e) => !e.kind.startsWith('dependency_'))
    .map((e) => `- ${e.id} ${inline(e.detail, 400)}`)
    .join('\n')}${more}`.replace(/\n$/u, '');
}

function areasSection(result: ScanResult, dropped: Dropped): string | undefined {
  const areas = result.facts?.risk?.areas ?? [];
  if (areas.length === 0) {
    return undefined;
  }
  const shown = dropped.has('moreAreas') ? areas.slice(0, 5) : areas.slice(0, 10);
  const note =
    result.facts?.risk?.lineRangesKnown === false
      ? '\n(Changed line ranges were not available: every function in a changed file counts.)'
      : '';
  // A reason already listed for a higher area (one route reached from many files) is counted, not
  // repeated, so one fact does not read as many.
  const seen = new Set<string>();
  const lines = shown.map((area, i) => {
    const unique = [...new Set(area.reasons)];
    const fresh = unique.filter((r) => !seen.has(r));
    for (const r of fresh) {
      seen.add(r);
    }
    const repeated = unique.length - fresh.length;
    const reasons = [
      ...fresh.map((r) => inline(r, 160)),
      ...(repeated > 0 ? [`${String(repeated)} reason(s) as above`] : []),
    ];
    return `${String(i + 1)}. ${inline(area.path, 200)} (score ${String(area.score)}): ${reasons.join('; ')}`;
  });
  return `## Areas to check (ranked)\n${lines.join('\n')}${note}`;
}

function dependencySection(result: ScanResult, dropped: Dropped): string | undefined {
  if (dropped.has('dependencyChanges')) {
    return undefined;
  }
  const entries = (result.facts?.diff?.entries ?? []).filter((e) =>
    e.kind.startsWith('dependency_'),
  );
  return entries.length === 0
    ? undefined
    : `## Dependency changes\n${entries.map((e) => `- ${inline(e.detail, 300)}`).join('\n')}`;
}

function repoMapSection(result: ScanResult, dropped: Dropped): string | undefined {
  const map = result.facts?.repoMap;
  if (map === undefined || dropped.has('repoMap')) {
    return undefined;
  }
  const lines = [
    `Modules${map.scope === 'changed_files' ? ' (changed files only)' : ''}: ${map.modules
      .slice(0, 8)
      .map(
        (m) =>
          `${inline(m.path, 80)} (${String(m.files)} files, ${String(m.routes)} routes${m.unguardedRoutes > 0 ? `, ${String(m.unguardedRoutes)} unguarded` : ''})`,
      )
      .join('; ')}`,
  ];
  if (map.hubs.length > 0) {
    lines.push(
      `Most-called: ${map.hubs
        .slice(0, 5)
        .map((h) => `${inline(h.name, 80)} (${String(h.callers)} callers)`)
        .join('; ')}`,
    );
  }
  return `## Repo map (short)\n${lines.join('\n')}`;
}

function instructions(): string {
  return [
    '## Instructions for your AI assistant',
    '- Items tagged [static] come from deterministic analysis: treat their facts as reliable, but verify the conclusion.',
    "- Items tagged [LLM] are suspicions from Kawal's AI review: check them before acting.",
    '- "No path found" means unknown, not safe.',
    '- Start with "Areas to check". For each finding: open the cited lines, confirm or refute, then fix and add a test.',
    '- If something is a false positive, tell the developer to reply on the PR: `false positive: <reason>`.',
  ].join('\n');
}
