import { blocksScan, compareStrings } from '@kawal/core';
import type { Finding, ScanResult } from '@kawal/core';

import { renderAiCalls } from './ai-calls.ts';
import type { AiCallView } from './ai-calls.ts';
import { inline } from './markdown.ts';

export interface AuditInput {
  readonly result: ScanResult;
  readonly label: string;
  /** From the injected clock, ISO 8601. */
  readonly generatedAt: string;
  /** What the level-2 review report left out to fit its limit (empty when nothing). */
  readonly reviewCut?: readonly string[];
  /** The model calls of the pull request's AI review (FR-AI-08); the section is left out when absent. */
  readonly aiCalls?: readonly AiCallView[];
}

/** Lists in the audit are shown up to this many rows each, then counted. */
const ROWS = 200;

function rows<T>(items: readonly T[], render: (item: T) => string): string[] {
  const lines = items.slice(0, ROWS).map(render);
  if (items.length > ROWS) {
    lines.push(
      `- … and ${String(items.length - ROWS)} more (not listed here; see the scan result JSON)`,
    );
  }
  return lines;
}

/**
 * The verbose audit report (FR-RPT-05, level 3): everything the scan recorded, in a fixed order, for
 * debugging and audit. It carries no secret value, no token and no whole file: findings are shown as
 * the scan holds them (code is cited by place), and a secret finding is shown by type and place only.
 * Per-stage timings are not part of the scan result, so none are listed.
 */
export function renderAudit(input: AuditInput): string {
  const { result } = input;
  const out: string[] = [`# Kawal audit report: ${inline(input.label, 160)}`, ''];
  out.push(
    '## Scan',
    `- Kawal ${inline(result.kawalVersion, 40)}, result schema ${String(result.schemaVersion)}`,
    `- Generated ${inline(input.generatedAt, 40)}`,
    `- Config: ${result.config.source === null ? 'defaults' : inline(result.config.source, 200)} (hash ${result.config.hash.slice(0, 12)})`,
    `- Advisory snapshot: ${typeof result.advisorySnapshotId === 'string' ? result.advisorySnapshotId.slice(0, 12) : 'none used'}`,
    `- Files scanned: ${String(result.files)}${result.delta === undefined ? ' (full scan)' : ` (change scan since ${inline(result.delta.mergeBase.slice(0, 12), 20)})`}`,
    '',
    '## Adapters',
    ...rows(result.adapters, (a) => {
      return `- ${inline(a.id, 60)} ${inline(a.version, 40)} (protocol ${inline(a.protocolVersion, 20)}, tier ${String(a.coverageTier)}): ${String(a.files)} files, ecosystems ${a.ecosystems.map((e) => inline(e, 40)).join(', ') || 'none'}`;
    }),
    '',
    '## Analyzers',
    ...rows(result.analyzers ?? [], (a) => {
      const reason = a.reason !== undefined ? `: ${inline(a.reason, 300)}` : '';
      const tool =
        a.tool === undefined
          ? ''
          : ` [${inline(a.tool, 40)}${a.version === undefined ? '' : ` ${inline(a.version, 40)}`}]`;
      const ruleset = a.ruleset === undefined ? '' : ` rules ${inline(a.ruleset, 40)}`;
      return `- ${inline(a.id, 60)}${tool}${ruleset}: ${a.status}${reason}`;
    }),
  );
  const facts = result.facts;
  out.push('', '## Facts');
  if (facts === undefined) {
    out.push('- none recorded');
  } else {
    if (facts.routes !== undefined) {
      out.push(`### Routes (${String(facts.routes.length)})`);
      out.push(
        ...rows(facts.routes, (r) => {
          const guards =
            r.guards.length === 0
              ? 'no guards'
              : `guards ${r.guards.map((g) => inline(g, 60)).join(', ')}`;
          return `- ${inline(r.method, 16)} ${inline(r.path, 200)} — ${inline(r.file, 200)}:${String(r.startLine)} — ${guards}${r.public ? ', public' : ''}`;
        }),
      );
    }
    if (facts.callGraph !== undefined) {
      const g = facts.callGraph;
      out.push(
        `### Call graph`,
        `- ${String(g.functions.length)} functions, ${String(g.calls.length)} calls, ${String(g.entries.length)} entry points${g.truncated ? ' — TRUNCATED: some functions and calls are missing; a missing call means unknown' : ''}`,
      );
    }
    if (facts.dependencies !== undefined) {
      out.push(
        `### Packages (${String(facts.dependencies.packages.length)}${facts.dependencies.truncated ? ', list truncated' : ''})`,
        ...rows(facts.dependencies.packages, (p) => {
          return `- ${inline(p.ecosystem, 40)}: ${inline(p.name, 200)} ${inline(p.version, 60)}${p.direct ? ' (direct)' : ''}${p.scope === 'dev' ? ' (dev)' : ''}`;
        }),
      );
    }
    if (facts.diff !== undefined) {
      out.push(
        `### Facts diff (${String(facts.diff.entries.length)}${facts.diff.truncated ? ', truncated' : ''})`,
        ...rows(
          facts.diff.entries,
          (e) =>
            `- ${e.id} ${e.kind}: ${inline(e.detail, 500)}${e.findingFingerprint === undefined ? '' : ` (finding ${e.findingFingerprint.slice(0, 12)})`}`,
        ),
      );
    }
    if (facts.risk !== undefined) {
      const risk = facts.risk;
      out.push(
        `### Risk scores (${String(risk.functions.length)} functions${risk.truncated ? ', lowest cut' : ''}; changed line ranges ${risk.lineRangesKnown ? 'known' : 'NOT available, every function in a changed file counted'})`,
        ...risk.functions.flatMap((f) => [
          `- ${String(f.score)} ${inline(f.name, 120)} (${inline(f.file, 200)}:${String(f.startLine)})`,
          ...f.signals.map(
            (s) =>
              `  - ${s.name} ${s.points >= 0 ? '+' : ''}${String(s.points)}: ${inline(s.detail, 400)}`,
          ),
        ]),
        '### Areas',
        ...rows(risk.areas, (a) => `- ${String(a.score)} ${inline(a.path, 200)}`),
      );
    }
  }
  const all = result.findings.toSorted((a, b) => compareStrings(a.fingerprint, b.fingerprint));
  const blocking = all.filter(
    (f) => f.status !== 'ignored' && blocksScan(f, result.delta !== undefined),
  );
  out.push(
    '',
    '## Gate',
    `- ${blocking.length > 0 ? `BLOCKED: ${String(blocking.length)} finding${blocking.length === 1 ? '' : 's'} at tier block${result.delta === undefined ? '' : ' that this change introduces'}` : 'Nothing at tier block that blocks'}; tiers come from the gate policy in the config (default: the risk-based tier).`,
    '',
    `## Findings (${String(all.length)}, including ignored)`,
    ...all.flatMap((f) => findingLines(f)),
  );
  if (input.reviewCut !== undefined && input.reviewCut.length > 0) {
    out.push('', '## Left out of the review report', ...input.reviewCut.map((c) => `- ${c}`));
  }
  if (input.aiCalls !== undefined) {
    out.push('', renderAiCalls(input.aiCalls).trimEnd());
  }
  return `${out.join('\n')}\n`;
}

function findingLines(f: Finding): string[] {
  const secret = f.kind === 'secret';
  const head = `### ${f.tier} · ${f.status} · ${f.kind}: ${inline(f.title, 200)}`;
  const lines = [
    '',
    head,
    `- ID ${inline(f.id, 100)}, fingerprint ${f.fingerprint}`,
    `- Where: ${inline(f.location.file, 200)}:${String(f.location.startLine)}-${String(f.location.endLine)}`,
    `- Scores: risk ${String(f.scores.risk)}, reachability ${f.scores.reachability}, exposure ${f.scores.exposure}; introduced by ${f.introducedBy}`,
  ];
  if (f.cwe !== undefined && f.cwe.length > 0) {
    lines.push(`- CWE: ${f.cwe.map((c) => inline(c, 20)).join(', ')}`);
  }
  if (f.advisories !== undefined && f.advisories.length > 0) {
    lines.push(`- Advisories: ${f.advisories.map((a) => inline(a, 40)).join(', ')}`);
  }
  if (f.path !== undefined && f.path.length > 0 && !secret) {
    lines.push(
      `- Path: ${f.path.map((s) => `${inline(s.location.file, 120)}:${String(s.location.startLine)} (${s.role})`).join(' → ')}`,
    );
  }
  // A secret is shown by type and place; nothing from its evidence goes into the report.
  if (!secret) {
    for (const item of f.evidence) {
      lines.push(
        `- Evidence from ${inline(item.analyzer, 60)} (${inline(item.ruleId ?? 'unknown rule', 120)}):`,
      );
      for (const [key, value] of Object.entries(item.data).toSorted(([a], [b]) =>
        compareStrings(a, b),
      )) {
        lines.push(
          `  - ${inline(key, 60)}: ${inline(typeof value === 'string' ? value : JSON.stringify(value), 300)}`,
        );
      }
    }
  }
  for (const decision of f.decisions) {
    lines.push(`- Decision: ${inline(JSON.stringify(decision), 300)}`);
  }
  return lines;
}
