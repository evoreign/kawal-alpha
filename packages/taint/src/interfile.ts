import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { parse, stringify } from 'yaml';

import { compareStrings, KawalError, sha256Hex, validateOpengrepReport } from '@kawal/core';
import type { Finding, LineRange, OpengrepResult } from '@kawal/core';

import { repoPathOf, taintFindings, taintSourceOf } from './findings.ts';
import type { FileOwner } from './findings.ts';
import { runOpengrep } from './opengrep.ts';
import type { OpengrepTool } from './opengrep.ts';

/** The parts of the call graph the interfile pass uses. */
export interface InterfileGraph {
  readonly functions: readonly {
    readonly id: string;
    readonly file: string;
    readonly name: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly params?: readonly string[];
  }[];
  readonly calls: readonly { readonly from: string; readonly to: string }[];
}

/** What the interfile pass needs. */
export interface InterfileInput {
  readonly tool: OpengrepTool;
  readonly snapshotRoot: string;
  readonly files: readonly string[];
  readonly tempDir: string;
  readonly graph: InterfileGraph;
  /** The findings already made, so the same sink is not reported twice. */
  readonly existing: readonly Finding[];
  readonly analyzer: string;
  readonly ruleset: string;
  readonly normalize: (file: string, range: LineRange) => Promise<string>;
  readonly ownerOf: (file: string) => FileOwner | undefined;
  readonly timeoutMs?: number;
}

/** The most functions summarized, and the most distinct callee names searched for. */
const MAX_SUMMARIES = 300;
const MAX_NAMES = 100;
/** How many times a summary may be passed on through a function that only forwards it. */
const MAX_HOPS = 2;
/** A function or method name safe to put in a pattern. */
const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Marks the rules of the second pass; what follows is {@link viaTag} of the callee's name. */
const VIA = '.via-';

/** Rule IDs are lowercase: the callee's name goes into the ID as a short hash. */
function viaTag(name: string): string {
  return sha256Hex(name).slice(0, 12);
}

type Rule = Record<string, unknown>;

/** A language the pass covers: its rule folder, its files, and how a parameter is written. */
interface LanguageSpec {
  /** The folder of Kawal's rules, `rules/<dir>/semgrep`. */
  readonly dir: string;
  readonly files: RegExp;
  /** The first pass's sources: every use of a function's parameter inside the function. */
  readonly sources: readonly unknown[];
}

/** The sources of the first pass for JavaScript and TypeScript. */
const PARAMETER_SOURCES = [
  {
    patterns: [
      { pattern: '$P' },
      {
        'pattern-either': [
          { 'pattern-inside': 'function $F(..., $P, ...) {...}' },
          { 'pattern-inside': 'function (..., $P, ...) {...}' },
          { 'pattern-inside': 'async function $F(..., $P, ...) {...}' },
          { 'pattern-inside': 'async function (..., $P, ...) {...}' },
          { 'pattern-inside': '(..., $P, ...) => {...}' },
          { 'pattern-inside': '(..., $P, ...) => $B' },
          { 'pattern-inside': 'async (..., $P, ...) => {...}' },
          { 'pattern-inside': 'async (..., $P, ...) => $B' },
          { 'pattern-inside': '$M(..., $P, ...) {...}' },
        ],
      },
    ],
  },
];

const PYTHON_SOURCES = [
  {
    patterns: [
      { pattern: '$P' },
      {
        'pattern-either': [
          { 'pattern-inside': 'def $F(..., $P, ...):\n    ...\n' },
          { 'pattern-inside': 'def $F(..., $P: $T, ...):\n    ...\n' },
          { 'pattern-inside': 'def $F(..., $P=$D, ...):\n    ...\n' },
          { 'pattern-inside': 'async def $F(..., $P, ...):\n    ...\n' },
        ],
      },
    ],
  },
];

const GO_SOURCES = [
  {
    patterns: [
      { pattern: '$P' },
      {
        'pattern-either': [
          { 'pattern-inside': 'func $F(..., $P $T, ...) {\n  ...\n}\n' },
          { 'pattern-inside': 'func ($R $RT) $F(..., $P $T, ...) {\n  ...\n}\n' },
          { 'pattern-inside': 'func(..., $P $T, ...) {\n  ...\n}\n' },
        ],
      },
    ],
  },
];

/** Languages whose rules are read; each needs a call graph with parameters. */
const LANGUAGES: readonly LanguageSpec[] = [
  { dir: 'js-ts', files: /\.(?:[cm]?[jt]sx?)$/, sources: PARAMETER_SOURCES },
  { dir: 'python', files: /\.py$/, sources: PYTHON_SOURCES },
  { dir: 'go', files: /\.go$/, sources: GO_SOURCES },
];

/**
 * Taint across files (ADR-015), in two Opengrep passes over Kawal's own taint rules, which only
 * follow values inside one file:
 * 1. Each rule with its sources replaced by "any parameter of a function" finds the functions
 *    that pass a parameter to a dangerous call (a summary: function, parameter, rule, the sink).
 * 2. Each rule with its sinks replaced by "calls of a summarized function, at that parameter"
 *    finds the places where the rule's real sources (request input) are passed to one. A match
 *    counts only when the call graph has a call from the function around it to that function, in
 *    another file; a name match alone is not enough.
 * The finding is at the sink inside the called function, with the source, the call, and the sink
 * as its path. It is a one-hop summary: a function that only forwards its parameter to another
 * summarized function is not followed. Rules are generated from Kawal's own rules; the only
 * names taken from the scanned code are function names that are plain identifiers.
 */
export async function interfileFindings(input: InterfileInput): Promise<Finding[]> {
  const found: Finding[] = [];
  for (const language of LANGUAGES) {
    found.push(...(await interfileFor(input, language)));
  }
  return found.toSorted((a, b) => compareStrings(a.fingerprint, b.fingerprint));
}

async function interfileFor(input: InterfileInput, language: LanguageSpec): Promise<Finding[]> {
  const rules = await readTaintRules(input.tool.rules, language.dir);
  const files = input.files.filter((file) => language.files.test(file));
  if (rules.size === 0 || files.length === 0) {
    return [];
  }
  const first = await runRules(
    input,
    files,
    language.dir,
    [...rules].map(([id, rule]) => summaryRule(id, rule, language.sources)),
  );
  let summaries = summariesOf(first, input.graph);
  if (summaries.length === 0) {
    return [];
  }
  // A function that only forwards its parameter to a summarized function is summarized too.
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const forwarding = callRules(summaries, rules).map((rule) => ({
      ...rule,
      'pattern-sources': language.sources,
    }));
    const found = forwardedOf(
      await runRules(input, files, language.dir, forwarding),
      summaries,
      input.graph,
    );
    if (found.length === 0) {
      break;
    }
    summaries = bounded([...summaries, ...found]);
  }
  const second = await runRules(input, files, language.dir, callRules(summaries, rules));
  return assemble(input, summaries, second);
}

// ------------------------------------------------------------------------- the rules

/** Kawal's taint-mode rules for the language, by id. */
async function readTaintRules(rulesDir: string, language: string): Promise<Map<string, Rule>> {
  const dir = path.join(rulesDir, language, 'semgrep');
  const names = await readdir(dir).catch(() => []);
  const rules = new Map<string, Rule>();
  for (const name of names.filter((n) => n.endsWith('.yaml')).toSorted(compareStrings)) {
    const data = parse(await readFile(path.join(dir, name), 'utf8')) as { rules?: unknown };
    for (const rule of Array.isArray(data.rules) ? (data.rules as Rule[]) : []) {
      if (rule.mode === 'taint' && typeof rule.id === 'string') {
        rules.set(rule.id, rule);
      }
    }
  }
  return rules;
}

/** The rule as a pass-one rule: parameters are the sources. */
export function summaryRule(
  id: string,
  rule: Rule,
  sources: readonly unknown[] = PARAMETER_SOURCES,
): Rule {
  return { ...rule, id, 'pattern-sources': sources };
}

/** What pass one learned about one function. */
export interface Summary {
  /** The id of Kawal's rule. */
  readonly rule: string;
  readonly fn: InterfileGraph['functions'][number];
  /** Position of the parameter. */
  readonly index: number;
  /** Where the dangerous call is. */
  readonly sink: Finding['location'];
}

/** The name calls of a function are written with: the last part of `Class.method`. */
export function calleeName(name: string): string | undefined {
  const last = name.split('.').at(-1) ?? '';
  return SIMPLE_NAME.test(last) ? last : undefined;
}

/**
 * Pass two's rules: for each rule and each callee name, the real sources of the rule and sinks that
 * are calls of that name with a value in the summarized parameter's position.
 */
export function callRules(summaries: readonly Summary[], rules: ReadonlyMap<string, Rule>): Rule[] {
  const byRuleAndName = new Map<string, Summary[]>();
  for (const summary of summaries) {
    const name = calleeName(summary.fn.name);
    if (name !== undefined) {
      const key = `${summary.rule}\u0000${name}`;
      byRuleAndName.set(key, [...(byRuleAndName.get(key) ?? []), summary]);
    }
  }
  const out: Rule[] = [];
  for (const [key, group] of [...byRuleAndName].toSorted((a, b) => compareStrings(a[0], b[0]))) {
    const [ruleId = '', name = ''] = key.split('\u0000');
    const rule = rules.get(ruleId);
    if (rule === undefined) {
      continue;
    }
    const positions = [...new Set(group.map((s) => s.index))].toSorted((a, b) => a - b);
    out.push({
      ...rule,
      id: `${ruleId}${VIA}${viaTag(name)}`,
      'pattern-sinks': positions.map((position) => ({
        patterns: [
          {
            'pattern-either': [
              { pattern: `${name}(${argumentsBefore(position)}$ARG, ...)` },
              { pattern: `$O.${name}(${argumentsBefore(position)}$ARG, ...)` },
            ],
          },
          { 'focus-metavariable': '$ARG' },
        ],
      })),
    });
  }
  return out;
}

/** `$A0, $A1, ` for the arguments before position 2: any value, each its own metavariable. */
function argumentsBefore(position: number): string {
  return Array.from({ length: position }, (_, i) => `$A${String(i)}, `).join('');
}

// ------------------------------------------------------------------------ running them

/** One match of a generated rule, with its paths already mapped to the repository. */
export interface Match {
  readonly rule: string;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  /** Where the untrusted value came from, and its text. */
  readonly source?: { readonly file: string; readonly startLine: number; readonly endLine: number };
  readonly sourceText?: string;
  readonly result: OpengrepResult;
}

async function runRules(
  input: InterfileInput,
  files: readonly string[],
  language: string,
  rules: readonly Rule[],
): Promise<Match[]> {
  if (rules.length === 0) {
    return [];
  }
  const dir = await mkdtemp(path.join(input.tempDir, 'kawal-interfile-'));
  try {
    const ruleDir = path.join(dir, 'rules', language, 'semgrep');
    await mkdir(ruleDir, { recursive: true });
    await writeFile(path.join(ruleDir, 'generated.yaml'), stringify({ rules }));
    const workDir = path.join(dir, 'work');
    await mkdir(workDir);
    const run = await runOpengrep({
      tool: { ...input.tool, rules: path.join(dir, 'rules') },
      snapshotRoot: input.snapshotRoot,
      files,
      workDir,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });
    const inScope = new Set(files);
    const matches: Match[] = [];
    for (const report of run.reports) {
      const checked = validateOpengrepReport(report);
      if (!checked.ok) {
        throw new KawalError('TAINT_OUTPUT_INVALID', 'The Opengrep report breaks its schema.');
      }
      for (const result of checked.value.results) {
        const file = repoPathOf(result.path, run);
        if (file === undefined || !inScope.has(file)) {
          continue;
        }
        const source = taintSourceOf(result, run, inScope);
        matches.push({
          rule: result.check_id,
          file,
          startLine: result.start.line,
          endLine: Math.max(result.end.line, result.start.line),
          ...(source === undefined ? {} : { source: source.location, sourceText: source.text }),
          result,
        });
      }
    }
    return matches.toSorted(
      (a, b) =>
        compareStrings(a.rule, b.rule) ||
        compareStrings(a.file, b.file) ||
        a.startLine - b.startLine,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------------- summaries

/**
 * The functions of the graph that hold a line. A callback that starts on the line of the call is
 * one of them as well as the function that makes the call, and a line alone cannot tell them
 * apart, so a caller counts when any of them has the call.
 */
function functionsAt(
  graph: InterfileGraph,
  file: string,
  line: number,
): InterfileGraph['functions'][number][] {
  return graph.functions.filter(
    (fn) => fn.file === file && fn.startLine <= line && line <= fn.endLine,
  );
}

/** The function that has the parameter a match's source names, and the parameter's position. */
function parameterOf(
  match: Match,
  graph: InterfileGraph,
): { fn: InterfileGraph['functions'][number]; index: number } | undefined {
  if (match.source === undefined || match.sourceText === undefined) {
    return undefined;
  }
  const { file, startLine } = match.source;
  const text = match.sourceText;
  const fn = graph.functions
    .filter(
      (f) =>
        f.file === file &&
        f.startLine <= startLine &&
        startLine <= f.endLine &&
        f.params?.includes(text) === true,
    )
    .toSorted((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
  const index = fn?.params?.indexOf(text) ?? -1;
  return fn === undefined || index < 0 || calleeName(fn.name) === undefined
    ? undefined
    : { fn, index };
}

/**
 * The summaries from pass one: a parameter's use that reaches a sink, where the function that
 * holds the use (the innermost one that has a parameter of that name) is in the call graph.
 */
export function summariesOf(matches: readonly Match[], graph: InterfileGraph): Summary[] {
  const seen = new Set<string>();
  const out: Summary[] = [];
  for (const match of matches) {
    const parameter = parameterOf(match, graph);
    if (parameter === undefined) {
      continue;
    }
    const key = `${match.rule}\u0000${parameter.fn.id}\u0000${String(parameter.index)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        rule: match.rule,
        ...parameter,
        sink: { file: match.file, startLine: match.startLine, endLine: match.endLine },
      });
    }
  }
  return bounded(out);
}

/**
 * The summaries of functions that pass a parameter on to a summarized function: a match of a
 * second-pass rule whose source is a parameter. It counts when the call graph has the call from
 * that function to the summarized one. The new summary keeps the original sink, so a finding is
 * reported where the value is finally used.
 */
export function forwardedOf(
  matches: readonly Match[],
  known: readonly Summary[],
  graph: InterfileGraph,
): Summary[] {
  const edges = new Set(graph.calls.map((call) => `${call.from}\u0000${call.to}`));
  const have = new Set(known.map((k) => `${k.rule}\u0000${k.fn.id}\u0000${String(k.index)}`));
  const out: Summary[] = [];
  for (const match of matches) {
    const at = match.rule.lastIndexOf(VIA);
    const parameter = parameterOf(match, graph);
    if (at < 0 || parameter === undefined) {
      continue;
    }
    const rule = match.rule.slice(0, at);
    const tag = match.rule.slice(at + VIA.length);
    const key = `${rule}\u0000${parameter.fn.id}\u0000${String(parameter.index)}`;
    const target = known.find(
      (k) =>
        k.rule === rule &&
        viaTag(calleeName(k.fn.name) ?? '') === tag &&
        k.fn.id !== parameter.fn.id &&
        edges.has(`${parameter.fn.id}\u0000${k.fn.id}`),
    );
    if (target !== undefined && !have.has(key)) {
      have.add(key);
      out.push({ rule, ...parameter, sink: target.sink });
    }
  }
  return out;
}

/** Bounded work: the most summaries, over at most MAX_NAMES distinct names, in a stable order. */
function bounded(summaries: readonly Summary[]): Summary[] {
  const sorted = summaries.toSorted(
    (a, b) =>
      compareStrings(a.fn.id, b.fn.id) || compareStrings(a.rule, b.rule) || a.index - b.index,
  );
  const names = new Set<string>();
  return sorted
    .filter((summary) => {
      const name = calleeName(summary.fn.name) ?? '';
      if (!names.has(name) && names.size >= MAX_NAMES) {
        return false;
      }
      names.add(name);
      return true;
    })
    .slice(0, MAX_SUMMARIES);
}

// -------------------------------------------------------------------------- findings

export async function assemble(
  input: InterfileInput,
  summaries: readonly Summary[],
  matches: readonly Match[],
): Promise<Finding[]> {
  const edges = new Set(input.graph.calls.map((call) => `${call.from}\u0000${call.to}`));
  const taken = new Set(
    input.existing.map(
      (f) =>
        `${f.evidence[0].ruleId ?? ''}\u0000${f.location.file}\u0000${String(f.location.startLine)}`,
    ),
  );
  const made: { finding: Finding; call: Finding['location'] }[] = [];
  for (const match of matches) {
    const at = match.rule.lastIndexOf(VIA);
    if (at < 0 || match.source === undefined) {
      continue;
    }
    const ruleId = match.rule.slice(0, at);
    const tag = match.rule.slice(at + VIA.length);
    const callers = functionsAt(input.graph, match.file, match.startLine);
    for (const summary of summaries) {
      // Another file than the function's: inside one file Opengrep already follows the value.
      if (
        summary.rule !== ruleId ||
        viaTag(calleeName(summary.fn.name) ?? '') !== tag ||
        summary.fn.file === match.file ||
        !callers.some((caller) => edges.has(`${caller.id}\u0000${summary.fn.id}`)) ||
        taken.has(`${ruleId}\u0000${summary.sink.file}\u0000${String(summary.sink.startLine)}`)
      ) {
        continue;
      }
      const sinkResult: OpengrepResult = {
        ...match.result,
        check_id: ruleId,
        path: `/view/${summary.sink.file}`,
        start: { line: summary.sink.startLine },
        end: { line: summary.sink.endLine },
      };
      const [finding] = await taintFindings({
        reports: [{ version: '0', results: [withSource(sinkResult, match)], errors: [] }],
        viewRoot: '/view',
        renamed: new Map(),
        files: new Set([summary.sink.file, match.source.file]),
        analyzer: input.analyzer,
        ruleset: input.ruleset,
        normalize: input.normalize,
        ownerOf: input.ownerOf,
      });
      if (finding !== undefined) {
        made.push({
          finding,
          call: { file: match.file, startLine: match.startLine, endLine: match.endLine },
        });
      }
    }
  }
  return made
    .map(({ finding, call }): Finding => {
      const [source, sink] = finding.path ?? [];
      return {
        ...finding,
        ...(source === undefined || sink === undefined
          ? {}
          : { path: [source, { location: call, role: 'call' as const }, sink] }),
      };
    })
    .toSorted((a, b) => compareStrings(a.fingerprint, b.fingerprint));
}

/** The pass-two match's own source as the trace of the synthetic result. */
function withSource(result: OpengrepResult, match: Match): OpengrepResult {
  const source = match.source;
  return {
    ...result,
    extra: {
      ...result.extra,
      dataflow_trace: {
        taint_source: [
          'CliLoc',
          [
            {
              path: `/view/${source?.file ?? ''}`,
              start: { line: source?.startLine ?? 1 },
              end: { line: source?.endLine ?? 1 },
            },
            match.sourceText ?? '',
          ],
        ],
      },
    },
  };
}
