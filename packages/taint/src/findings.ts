import path from 'node:path';

import {
  compareStrings,
  computeFingerprint,
  computeRenameKey,
  cweDefaultBase,
  isRepoPath,
  KawalError,
  scoreRisk,
  validateOpengrepReport,
} from '@kawal/core';
import type { Finding, FingerprintInput, LineRange, OpengrepResult } from '@kawal/core';

import type { OpengrepRun } from './opengrep.ts';
import { suggestedFixOf } from './suggested-fix.ts';

/** The adapter that owns a file, with its claimed coverage tier. */
export interface FileOwner {
  readonly adapterId: string;
  readonly coverageTier: 1 | 2 | 3;
}

/** An Opengrep run, plus what turning it into findings needs. */
export interface TaintFindingsInput extends Omit<OpengrepRun, 'unread'> {
  /** The files in scope; matches anywhere else are dropped. */
  readonly files: ReadonlySet<string>;
  /** Recorded in each finding's evidence, e.g. `opengrep@1.30.2`. */
  readonly analyzer: string;
  /** The rule-set version (FR-UX-11), recorded in each finding's evidence. */
  readonly ruleset: string;
  /** Normalized code of lines of a file in scope (the owning adapter's normalizer). */
  readonly normalize: (file: string, range: LineRange) => Promise<string>;
  readonly ownerOf: (file: string) => FileOwner | undefined;
}

/** Severity of a `bug` finding on CVSS's scale: low, so its risk is 40 and its tier `info`. */
const BUG_BASE = 4;

/** Default severity for a weakness without an entry in core's CWE table: medium. */
const DEFAULT_BASE = 5;

/**
 * Turns Opengrep's reports into code findings (FR-TAINT-01, Tier 3), sorted by fingerprint:
 * - **Fingerprint** (ARCHITECTURE §4.4): the rule, the normalized code of the untrusted value's
 *   source (empty for pattern rules) and of the matched sink, and the sink's file, which stands
 *   in for its symbol until symbols are resolved (Tier 1). No line numbers, so a finding keeps its
 *   fingerprint when lines move, and the same code matched twice in a file is one finding, with
 *   the other places in the evidence.
 * - **Score** (ARCHITECTURE §6): the CWE default base; reachability and exposure are unknown at
 *   Tier 3.
 * - The reports quote scanned code (`extra.lines`, metavariables); none of it is copied.
 * Throws `TAINT_OUTPUT_INVALID` when a report doesn't match its schema.
 */
export async function taintFindings(input: TaintFindingsInput): Promise<Finding[]> {
  const results: OpengrepResult[] = [];
  for (const report of input.reports) {
    const checked = validateOpengrepReport(report);
    if (!checked.ok) {
      const first = checked.error[0];
      throw new KawalError(
        'TAINT_OUTPUT_INVALID',
        `The Opengrep report breaks its schema${first === undefined ? '' : ` (${first.path || '/'} ${first.message})`}.`,
      );
    }
    results.push(...checked.value.results);
  }
  const byFingerprint = new Map<string, Finding[]>();
  for (const result of results) {
    const finding = await toFinding(result, input);
    if (finding !== undefined) {
      byFingerprint.set(finding.fingerprint, [
        ...(byFingerprint.get(finding.fingerprint) ?? []),
        finding,
      ]);
    }
  }
  return [...byFingerprint.values()]
    .map((group) => withOtherLocations(group))
    .filter((finding): finding is Finding => finding !== undefined)
    .toSorted((a, b) => compareStrings(a.fingerprint, b.fingerprint));
}

async function toFinding(
  result: OpengrepResult,
  input: TaintFindingsInput,
): Promise<Finding | undefined> {
  const file = repoPathOf(result.path, input);
  if (file === undefined || !input.files.has(file)) {
    return undefined;
  }
  const sink: Finding['location'] = {
    file,
    startLine: result.start.line,
    endLine: Math.max(result.end.line, result.start.line),
  };
  const source = sourceOf(result, input);
  const kind = result.extra.metadata.kind ?? 'taint';
  // A match inside a comment normalizes to nothing, which would give every such match of a rule in
  // a file the same fingerprint; the matched text, spaces collapsed, tells them apart.
  const normalizedSink =
    (await input.normalize(file, rangeOf(sink))) ||
    (typeof result.extra.lines === 'string' ? result.extra.lines.replace(/\s+/g, ' ').trim() : '');
  const identity: FingerprintInput =
    kind === 'iac' || kind === 'bug'
      ? // Opengrep doesn't name the resource: the normalized matched lines stand in for it.
        {
          kind,
          ruleId: result.check_id,
          file,
          resourceId: normalizedSink,
        }
      : {
          kind,
          ruleId: result.check_id,
          normalizedSource:
            source === undefined ? '' : await input.normalize(source.file, rangeOf(source)),
          normalizedSink,
          sinkSymbol: file,
        };
  const fingerprint = computeFingerprint(identity);
  // I3: what the finding keeps when only its file changes, so a rename can be followed.
  const renameKey = computeRenameKey(identity);
  const cwe = [...new Set(result.extra.metadata.cwe)].toSorted(compareStrings);
  const known = cweDefaultBase(cwe);
  // A bug is not a weakness an attacker uses: low risk, `info` by default, so it never blocks
  // unless a team's gate says so (`kind == 'bug'`). Reachability doesn't change what it is.
  const { risk, tier, terms } =
    kind === 'bug'
      ? scoreRisk({ base: BUG_BASE, reachability: 'not_applicable' })
      : scoreRisk({ base: known ?? DEFAULT_BASE, reachability: 'unknown' });
  const owner = input.ownerOf(file);
  const suggested = suggestedFixOf(result);
  return {
    id: `${kind}-${fingerprint.slice(0, 16)}`,
    fingerprint,
    kind,
    ...(owner === undefined ? {} : { language: owner.adapterId }),
    coverageTier: owner?.coverageTier ?? 3,
    title: result.extra.metadata.title,
    cwe,
    location: sink,
    ...(suggested === undefined ? {} : { suggestedFix: suggested }),
    ...(source === undefined
      ? {}
      : {
          path: [
            { location: source, role: 'source' as const },
            { location: sink, role: 'sink' as const },
          ],
        }),
    evidence: [
      {
        analyzer: input.analyzer,
        ruleId: result.check_id,
        // The rule's own explanation: fixed text from Kawal's rules, which may not contain a
        // metavariable (rules.test.ts), so no code of the scanned repository is in it.
        data: {
          ruleset: input.ruleset,
          message: result.extra.message.slice(0, 1000),
          ...(renameKey === undefined ? {} : { renameKey }),
        },
      },
    ],
    scores: {
      reachability: 'unknown',
      exposure: 'unknown',
      risk,
      inputs: {
        ...terms,
        severitySource:
          kind === 'bug' ? 'bug' : known === undefined ? 'default' : `cwe:${cwe.join(',')}`,
      },
    },
    decisions: [],
    tier,
    // A local full scan has no pull request: everything found is already in the code.
    status: 'baseline',
    introducedBy: 'base',
  };
}

/** The repository path of a file in the scanned folder of copies. */
export function repoPathOf(absolute: string, run: Omit<OpengrepRun, 'unread'>): string | undefined {
  if (!path.isAbsolute(absolute)) {
    return undefined;
  }
  const relative = path.relative(run.viewRoot, absolute).split(path.sep).join('/');
  const file = run.renamed.get(relative) ?? relative;
  return isRepoPath(file) ? file : undefined;
}

/**
 * Where a taint rule's untrusted value came from: the first location in its trace (Opengrep's
 * `["CliLoc", [location, code]]`, possibly nested in a `CliCall`), when it is in a file in scope.
 */
function sourceOf(
  result: OpengrepResult,
  input: TaintFindingsInput,
): Finding['location'] | undefined {
  const location = firstLocation(result.extra.dataflow_trace?.taint_source);
  if (location === undefined) {
    return undefined;
  }
  const file = repoPathOf(location.path, input);
  return file === undefined || !input.files.has(file)
    ? undefined
    : {
        file,
        startLine: location.startLine,
        endLine: Math.max(location.endLine, location.startLine),
      };
}

/**
 * Where a taint rule's untrusted value came from, with the text of the value, for the first step
 * of the trace that is in `inScope`. The text is only used to match names, never copied.
 */
export function taintSourceOf(
  result: OpengrepResult,
  run: OpengrepRun,
  inScope: ReadonlySet<string>,
): { location: Finding['location']; text: string } | undefined {
  const step = firstStep(result.extra.dataflow_trace?.taint_source);
  if (step === undefined) {
    return undefined;
  }
  const file = repoPathOf(step.path, run);
  return file === undefined || !inScope.has(file)
    ? undefined
    : {
        location: {
          file,
          startLine: step.startLine,
          endLine: Math.max(step.endLine, step.startLine),
        },
        text: step.text,
      };
}

/** The first `["CliLoc", [location, code]]` of a trace, nested calls included. */
function firstStep(
  value: unknown,
): { path: string; startLine: number; endLine: number; text: string } | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  if (value[0] === 'CliLoc' && Array.isArray(value[1])) {
    const location = firstLocation(value[1][0]);
    const text: unknown = value[1][1];
    return location !== undefined && typeof text === 'string' ? { ...location, text } : undefined;
  }
  for (const item of value) {
    const found = firstStep(item);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function firstLocation(
  value: unknown,
): { path: string; startLine: number; endLine: number } | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstLocation(item);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const { path: file, start, end } = value as { path?: unknown; start?: unknown; end?: unknown };
  const lineOf = (position: unknown) => {
    const line = (position as { line?: unknown } | undefined)?.line;
    return typeof line === 'number' && Number.isInteger(line) && line >= 1 ? line : undefined;
  };
  const startLine = lineOf(start);
  const endLine = lineOf(end);
  return typeof file === 'string' && startLine !== undefined && endLine !== undefined
    ? { path: file, startLine, endLine }
    : undefined;
}

function rangeOf(location: Finding['location']): LineRange {
  return { startLine: location.startLine, endLine: location.endLine };
}

/** Orders places by file, then start line, then end line. */
function compareLocations(a: Finding['location'], b: Finding['location']): number {
  return compareStrings(a.file, b.file) || a.startLine - b.startLine || a.endLine - b.endLine;
}

/**
 * Orders the findings of one fingerprint group by sink, then source (none first), so the one
 * reported doesn't depend on the order of Opengrep's results.
 */
function compareFindings(a: Finding, b: Finding): number {
  const sourceA = a.path?.[0]?.location;
  const sourceB = b.path?.[0]?.location;
  return (
    compareLocations(a.location, b.location) ||
    (sourceA === undefined || sourceB === undefined
      ? Number(sourceA !== undefined) - Number(sourceB !== undefined)
      : compareLocations(sourceA, sourceB))
  );
}

/** The group's first place as the finding; the other places as evidence. */
function withOtherLocations(group: readonly Finding[]): Finding | undefined {
  const sorted = group.toSorted(compareFindings);
  const first = sorted[0];
  if (first === undefined) {
    return undefined;
  }
  const key = (l: Finding['location']) => `${l.file}:${String(l.startLine)}`;
  const others = [...new Set(sorted.map((f) => key(f.location)))]
    .filter((k) => k !== key(first.location))
    .toSorted(compareStrings);
  if (others.length === 0) {
    return first;
  }
  const [evidence, ...rest] = first.evidence;
  return {
    ...first,
    evidence: [{ ...evidence, data: { ...evidence.data, otherLocations: others } }, ...rest],
  };
}
