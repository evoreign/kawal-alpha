// The proposed lane on a pull request (ADR-016): Jev ranks the functions the change touched, one
// Haiku voter per top target reads it with its diff and neighbours and votes raise or not, the raised
// items are ranked again by Jev, and a final Haiku keeps the real ones. Compared with bench-pr.ts arm A
// (a single prompt with the diff and the changed files). Not a test: it needs the network and a key.
//
//   KAWAL_BENCH_MODEL=anthropic/claude-haiku-5.5 node --env-file=../../.env scripts/bench-pr-pipeline.ts \
//     <clone> <base ref> <answers folder> <change scan json> <full scan json of the head> [top N] [runs]
//
// The call graph of the whole head comes from a full scan, as the sandbox would build it for the
// context bundle; the change scan alone covers only the changed files. Voters have no tools.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parseChangedLines } from '../src/delta.ts';
import { parseIssues } from './bench-assist-lib.ts';
import type { ReportedIssue } from './bench-assist-lib.ts';

interface Fn {
  readonly id: string;
  readonly file: string;
  readonly name: string;
  readonly startLine: number;
  readonly endLine: number;
}
interface Scan {
  readonly facts?: {
    readonly callGraph?: {
      readonly functions: Fn[];
      readonly calls: { from: string; to: string }[];
      readonly entries: { function: string; method: string; path: string; guards: string[] }[];
    };
  };
  readonly findings: {
    readonly title: string;
    readonly tier: string;
    readonly status: string;
    readonly location: { file: string; startLine: number; endLine: number };
  }[];
}
interface Span {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}
interface Answers {
  readonly vulnerabilities: { id: string; introducedBy: string; location: Span; source?: Span }[];
  readonly safe: { id: string; location: Span }[];
}

const MODEL = process.env.KAWAL_BENCH_MODEL;
const JEV = process.env.KAWAL_JEV_MODEL ?? 'typesafe/jev-1.14';
const apiKey = process.env.OPENROUTER_API_KEY;
const [clone, baseRef, answersDir, prScanFile, fullScanFile, topArg, runsArg] = process.argv
  .slice(2)
  .filter((a) => a !== '--');
if (
  !apiKey ||
  !MODEL ||
  fullScanFile === undefined ||
  clone === undefined ||
  baseRef === undefined ||
  answersDir === undefined ||
  prScanFile === undefined
) {
  process.stderr.write(
    'usage: bench-pr-pipeline <clone> <base> <answers> <change scan> <full scan> [top N] [runs]\n',
  );
  process.exit(2);
}
const TOP = Number(topArg ?? 20);
const RUNS = Number(runsArg ?? 2);
const SLACK = 3;

const git = (...args: string[]): string =>
  execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const answers = JSON.parse(readFileSync(path.join(answersDir, 'expected.json'), 'utf8')) as Answers;
const prScan = JSON.parse(readFileSync(prScanFile, 'utf8')) as Scan;
const fullScan = JSON.parse(readFileSync(fullScanFile, 'utf8')) as Scan;
const graph = fullScan.facts?.callGraph;
if (graph === undefined) {
  throw new Error('the full scan has no call graph');
}
const byId = new Map(graph.functions.map((f) => [f.id, f]));
const hunks = parseChangedLines(git('diff', '-U0', '--no-color', `${baseRef}...HEAD`));

const text = (file: string): string[] => readFileSync(path.join(clone, file), 'utf8').split('\n');
const code = (fn: Fn, max = 160): string =>
  text(fn.file)
    .slice(fn.startLine - 1, Math.min(fn.endLine, fn.startLine - 1 + max))
    .map((line, i) => `${String(fn.startLine + i).padStart(4)}  ${line}`)
    .join('\n');
const neighbours = (fn: Fn, dir: 'in' | 'out'): Fn[] =>
  [
    ...new Set(
      graph.calls
        .filter((c) => (dir === 'in' ? c.to === fn.id : c.from === fn.id) && c.from !== c.to)
        .map((c) => (dir === 'in' ? c.from : c.to)),
    ),
  ]
    .map((id) => byId.get(id))
    .filter((f): f is Fn => f !== undefined)
    .slice(0, 3);
const changedLinesOf = (fn: Fn): string =>
  (hunks.get(fn.file) ?? [])
    .filter(([a, b]) => a <= fn.endLine && b >= fn.startLine)
    .map(([a, b]) => (a === b ? String(a) : `${String(a)}-${String(b)}`))
    .join(', ');

// Changed functions: those whose lines overlap the change (the innermost is what Jev should judge,
// but an enclosing function is kept too; the voter sees both through the diff lines).
const changed = graph.functions.filter((fn) => changedLinesOf(fn) !== '');

let spent = 0;
let calls = 0;
async function jev(state: string, question: string): Promise<number> {
  const response = await fetch('https://openrouter.ai/api/alpha/decisions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey ?? ''}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: JEV,
      state,
      questions: { q: { type: 'noul', instructions: question } },
    }),
  });
  if (!response.ok) {
    throw new Error(`Jev ${String(response.status)}: ${(await response.text()).slice(0, 200)}`);
  }
  const body = (await response.json()) as {
    answers: { q: { noul: number } };
    usage?: { cost?: number };
  };
  spent += body.usage?.cost ?? 0;
  calls += 1;
  return body.answers.q.noul;
}
async function haiku(prompt: string): Promise<string> {
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey ?? ''}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!response.ok) {
    throw new Error(`Model ${String(response.status)}: ${(await response.text()).slice(0, 200)}`);
  }
  const body = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { cost?: number };
  };
  spent += body.usage?.cost ?? 0;
  calls += 1;
  return body.choices?.[0]?.message?.content ?? '';
}
async function inBatches<T, R>(
  items: readonly T[],
  size: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  }
  return out;
}

const entryOf = (fn: Fn): string => {
  const e = graph.entries.find((x) => x.function === fn.id);
  return e === undefined
    ? 'not a route handler'
    : `handles ${e.method} ${e.path}; guards: ${e.guards.join(', ') || 'none'}`;
};
const card = (fn: Fn): string =>
  `Function ${fn.name} in ${fn.file}, lines ${String(fn.startLine)}-${String(fn.endLine)}; the change touched lines ${changedLinesOf(fn)}; ${entryOf(fn)}; called by ${
    neighbours(fn, 'in')
      .map((f) => f.name)
      .join(', ') || 'no known callers'
  }.`;

const NARROW =
  'This function was changed by a pull request. Does the change look like it introduced a security flaw or a logic mistake that a reviewer should examine closely? Answer yes only when the state gives a specific reason.';
const VOTER = `You are one of several reviewers of a pull request. You look at one function that the change touched, its neighbours, and the lines the change touched. Decide whether the change introduced a real security flaw or a logic mistake there (the code does something other than what it should), including problems that come from how the changed code interacts with the neighbours. Be skeptical: code that looks like a flaw but is correct (parameterized queries, allowlists, containment checks, constant arguments, a deliberately public route) must not be raised. Raise only a problem you can point to on a specific line.

Answer with ONLY JSON: {"raise": true|false, "issues": [{"file": "<path>", "line": <number>, "problem": "<one sentence>"}]}. Use "issues": [] when raise is false.`;
const RANK =
  'Is this a serious problem that a developer should look at before anything else in this pull request?';
const FINAL = `You are the final reviewer of a pull request. Below are problems raised by other reviewers, highest priority first, each with the code it concerns, followed by a static analysis report. Keep only the problems that are real. Drop any that describe correct code. You may add a problem you see in the code shown if the others missed it.

Answer with ONLY a JSON array: [{"file": "<path>", "line": <number>, "problem": "<one sentence>"}]. Use [] if none are real.`;

const near = (i: ReportedIssue, s: Span): boolean =>
  i.file === s.file && i.line >= s.startLine - SLACK && i.line <= s.endLine + SLACK;
const change = answers.vulnerabilities.filter((v) => v.introducedBy !== 'base');
const base = answers.vulnerabilities.filter((v) => v.introducedBy === 'base');
const hitBy = (issues: ReportedIssue[]) =>
  change.filter((v) =>
    issues.some((i) => near(i, v.location) || (v.source !== undefined && near(i, v.source))),
  );
const staticIssues: ReportedIssue[] = prScan.findings.map((f) => ({
  file: f.location.file,
  line: f.location.startLine,
  problem: f.title,
}));
const staticHits = new Set(hitBy(staticIssues).map((v) => v.id));
const flawedFns = new Set(
  change.flatMap((v) =>
    changed
      .filter(
        (fn) =>
          near(
            { file: fn.file, line: fn.startLine, problem: '' },
            { ...v.location, startLine: v.location.startLine, endLine: v.location.endLine },
          ) ||
          (fn.file === v.location.file &&
            fn.startLine <= v.location.startLine &&
            fn.endLine >= v.location.startLine),
      )
      .map((fn) => fn.id),
  ),
);

// Stage 1 (once: Jev is deterministic): rank the changed functions.
const ranked = (
  await inBatches(changed, 4, async (fn) => ({
    fn,
    p: await jev(`${card(fn)}\n\nCode:\n${code(fn)}`, NARROW),
  }))
).toSorted((a, b) => b.p - a.p || (a.fn.id < b.fn.id ? -1 : 1));
const targets = ranked.slice(0, TOP).map((r) => r.fn);
const stage1Cost = spent;
const lines = [
  `Models: voters and final ${MODEL}; Jev ${JEV}. ${String(changed.length)} changed functions, ${String(flawedFns.size)} contain a planted place of the change. Jev's top ${String(TOP)} holds ${String(targets.filter((f) => flawedFns.has(f.id)).length)} of them (stage 1 cost ${stage1Cost.toFixed(4)} USD). Static scan alone finds ${String(staticHits.size)}/${String(change.length)}.`,
  '',
  '| Run | Voters raised | Final: introduced found | + static findings | Pre-existing reported | Look-alikes reported | Other | Cost (stages 2 to 4) |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
];
for (let run = 1; run <= RUNS; run++) {
  const before = spent;
  const votes = await inBatches(targets, 4, async (fn) => {
    const parts = [
      `<function>\n${card(fn)}\n${code(fn)}\n</function>`,
      ...neighbours(fn, 'in').map(
        (f) => `<caller name="${f.name}" file="${f.file}">\n${code(f, 80)}\n</caller>`,
      ),
      ...neighbours(fn, 'out').map(
        (f) => `<callee name="${f.name}" file="${f.file}">\n${code(f, 80)}\n</callee>`,
      ),
    ];
    const answer = await haiku(`${VOTER}\n\n${parts.join('\n\n')}`);
    const raise = /"raise"\s*:\s*true/u.test(answer);
    return { fn, issues: raise ? parseIssues(answer) : [] };
  });
  const items = votes.flatMap((v) => v.issues.map((issue) => ({ issue, fn: v.fn })));
  const sorted = (
    await inBatches(items, 4, async (item) => ({
      ...item,
      p: await jev(
        `${card(item.fn)}\n\nA reviewer raised: line ${String(item.issue.line)}: ${item.issue.problem}\n\nCode:\n${code(item.fn)}`,
        RANK,
      ),
    }))
  ).toSorted((a, b) => b.p - a.p);
  let final: ReportedIssue[] = [];
  if (sorted.length > 0) {
    const body = sorted
      .map(
        (s, i) =>
          `<raised rank="${String(i + 1)}" priority="${s.p.toFixed(2)}" file="${s.issue.file}" line="${String(s.issue.line)}">\n${s.issue.problem}\n${code(s.fn, 80)}\n</raised>`,
      )
      .join('\n\n');
    const staticText = prScan.findings
      .map((f) => `- ${f.tier} ${f.location.file}:${String(f.location.startLine)} ${f.title}`)
      .join('\n');
    final = parseIssues(
      await haiku(`${FINAL}\n\n${body}\n\n<static_report>\n${staticText}\n</static_report>`),
    );
  }
  const found = new Set(hitBy(final).map((v) => v.id));
  const withStatic = new Set([...found, ...staticHits]);
  const pre = base.filter((v) => final.some((i) => near(i, v.location))).length;
  const looks = answers.safe.filter((s) => final.some((i) => near(i, s.location))).length;
  const other = final.filter(
    (i) => ![...answers.vulnerabilities, ...answers.safe].some((e) => near(i, e.location)),
  ).length;
  lines.push(
    `| ${String(run)} | ${String(votes.filter((v) => v.issues.length > 0).length)} of ${String(targets.length)} | ${String(found.size)}/${String(change.length)} | ${String(withStatic.size)}/${String(change.length)} | ${String(pre)}/${String(base.length)} | ${String(looks)} | ${String(other)} | ${(spent - before).toFixed(4)} USD |`,
  );
}
process.stdout.write(
  `${lines.join('\n')}\n\nCalls: ${String(calls)}; total ${spent.toFixed(4)} USD.\n`,
);
