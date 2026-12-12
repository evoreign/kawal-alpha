// The proposed AI lane end to end, as an experiment (ADR-016): static scan, Jev narrows, one Haiku
// "voter" per target looks at it with its neighbours' code and votes raise or not, the yes votes are
// consolidated, Jev ranks them, and a final Haiku writes the review. Scored against the answer key.
// Not a test: it needs the network and a key and spends a little money. Run by hand:
//
//   KAWAL_BENCH_MODEL=anthropic/claude-haiku-5.5 node --env-file=.env scripts/bench-pipeline.ts <app folder> [top N]
//
// The voters get no tools: their "exploration" is the bundle (the function, up to 3 callers and 3
// callees with their code). A tool-using explorer would be a later experiment.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { parseIssues, score } from './bench-assist-lib.ts';
import type { Expected, ReportedIssue } from './bench-assist-lib.ts';

/** Runs `kawal scan` and returns its JSON. A scan whose gate blocks exits with code 4; that is not a failure here. */
function scanOutput(args: string[]): string {
  const run = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (run.stdout === '') {
    throw new Error('kawal scan produced no output');
  }
  return run.stdout;
}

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
      readonly entries: {
        function: string;
        method: string;
        path: string;
        guards: string[];
        public: boolean;
      }[];
    };
  };
  readonly findings: {
    readonly title: string;
    readonly tier: string;
    readonly location: { file: string; startLine: number };
  }[];
}

const MODEL = process.env.KAWAL_BENCH_MODEL;
const JEV = process.env.KAWAL_JEV_MODEL ?? 'typesafe/jev-1.14';
const apiKey = process.env.OPENROUTER_API_KEY;
const [dir, topArg] = process.argv.slice(2).filter((arg) => arg !== '--');
if (!apiKey || !MODEL || dir === undefined) {
  process.stderr.write(
    'usage: OPENROUTER_API_KEY=... KAWAL_BENCH_MODEL=<id> bench-pipeline <app> [top N]\n',
  );
  process.exit(2);
}
const TOP = Number(topArg ?? 20);
const appDir = path.resolve(dir);
const answers = existsSync(`${appDir}.answers`) ? `${appDir}.answers` : appDir;
const expected = JSON.parse(readFileSync(path.join(answers, 'expected.json'), 'utf8')) as Expected;
const scan = JSON.parse(
  scanOutput([path.resolve(import.meta.dirname, '../src/main.ts'), 'scan', appDir]),
) as Scan;
const graph = scan.facts?.callGraph;
if (graph === undefined) {
  throw new Error('the scan has no call graph');
}
const byId = new Map(graph.functions.map((f) => [f.id, f]));

const code = (fn: Fn): string =>
  readFileSync(path.join(appDir, fn.file), 'utf8')
    .split('\n')
    .slice(fn.startLine - 1, fn.endLine)
    .map((line, i) => `${String(fn.startLine + i).padStart(4)}  ${line}`)
    .join('\n');
const neighbours = (fn: Fn, direction: 'in' | 'out'): Fn[] =>
  [
    ...new Set(
      graph.calls
        .filter((c) => (direction === 'in' ? c.to === fn.id : c.from === fn.id) && c.from !== c.to)
        .map((c) => (direction === 'in' ? c.from : c.to)),
    ),
  ]
    .map((id) => byId.get(id))
    .filter((f): f is Fn => f !== undefined)
    .slice(0, 3);

function card(fn: Fn): string {
  const entry = graph?.entries.find((e) => e.function === fn.id);
  const found = scan.findings.filter(
    (f) =>
      f.location.file === fn.file &&
      f.location.startLine >= fn.startLine &&
      f.location.startLine <= fn.endLine,
  );
  return [
    `Function ${fn.name} in ${fn.file}, lines ${String(fn.startLine)} to ${String(fn.endLine)}.`,
    entry === undefined
      ? 'It is not a route handler.'
      : `It handles ${entry.method} ${entry.path}; guards: ${entry.guards.join(', ') || 'none'}.`,
    `Called by: ${
      neighbours(fn, 'in')
        .map((f) => f.name)
        .join(', ') || 'no known callers'
    }.`,
    found.length === 0
      ? 'Static analysis found nothing in it.'
      : `Static analysis found: ${found.map((f) => `${f.title} (${f.tier})`).join('; ')}.`,
  ].join('\n');
}

let spent = 0;
let tokens = 0;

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
    usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  };
  spent += body.usage?.cost ?? 0;
  tokens += (body.usage?.prompt_tokens ?? 0) + (body.usage?.completion_tokens ?? 0);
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

// Stage 1: Jev narrows. Every function, card plus code, one question.
const NARROW =
  'Does this function look like it could contain a security flaw or a logic mistake that a reviewer should examine closely? Answer yes only when the state gives a specific reason.';
const functions = graph.functions.toSorted((a, b) => (a.id < b.id ? -1 : 1));
const ranked = (
  await inBatches(functions, 4, async (fn) => ({
    fn,
    p: await jev(`${card(fn)}\n\nCode:\n${code(fn)}`, NARROW),
  }))
).toSorted((a, b) => b.p - a.p || (a.fn.id < b.fn.id ? -1 : 1));
const targets = ranked.slice(0, TOP).map((r) => r.fn);

// Stage 2: one voter per target, with the function and its neighbours' code. Each votes raise or not.
const VOTER = `You are one of several reviewers. Each looks at one function and its neighbours. Decide whether this function has a real security flaw or a logic mistake (the code does something other than what it should). Be skeptical: code that looks like a flaw but is correct (parameterized queries, allowlists, containment checks, constant arguments) must not be raised. Raise only a problem you can point to on a specific line.

Answer with ONLY JSON: {"raise": true|false, "issues": [{"file": "<path>", "line": <number>, "problem": "<one sentence>"}]}. Use "issues": [] when raise is false.`;
const votes = await inBatches(targets, 4, async (fn) => {
  const parts = [
    `<function>\n${card(fn)}\n${code(fn)}\n</function>`,
    ...neighbours(fn, 'in').map(
      (f) => `<caller name="${f.name}" file="${f.file}">\n${code(f)}\n</caller>`,
    ),
    ...neighbours(fn, 'out').map(
      (f) => `<callee name="${f.name}" file="${f.file}">\n${code(f)}\n</callee>`,
    ),
  ];
  const answer = await haiku(`${VOTER}\n\n${parts.join('\n\n')}`);
  const raise = /"raise"\s*:\s*true/u.test(answer);
  return { fn, raise, issues: raise ? parseIssues(answer) : [] };
});
const yes = votes.filter((v) => v.raise && v.issues.length > 0);

// Stage 3: consolidate, then Jev ranks the raised items so the most serious come first.
const items = yes.flatMap((v) => v.issues.map((issue) => ({ issue, fn: v.fn })));
const RANK =
  'Is this a serious problem that a developer should look at before anything else in this change?';
const sorted = (
  await inBatches(items, 4, async (item) => ({
    ...item,
    p: await jev(
      `${card(item.fn)}\n\nA reviewer raised: line ${String(item.issue.line)}: ${item.issue.problem}\n\nCode:\n${code(item.fn)}`,
      RANK,
    ),
  }))
).toSorted((a, b) => b.p - a.p);

// Stage 4: the final reviewer reads the raised items, highest priority first, with their code, and
// keeps the real ones.
const FINAL = `You are the final reviewer of a code change. Below are problems raised by other reviewers, highest priority first, each with the code it concerns. Keep only the ones that are real. Drop any that describe correct code. You may add a problem you see in the code shown if the other reviewers missed it.

Answer with ONLY a JSON array: [{"file": "<path>", "line": <number>, "problem": "<one sentence>"}]. Use [] if none are real.`;
let final: ReportedIssue[] = [];
if (sorted.length > 0) {
  const body = sorted
    .map(
      (s, i) =>
        `<raised rank="${String(i + 1)}" priority="${s.p.toFixed(2)}" file="${s.issue.file}" line="${String(s.issue.line)}">\n${s.issue.problem}\n${code(s.fn)}\n</raised>`,
    )
    .join('\n\n');
  final = parseIssues(await haiku(`${FINAL}\n\n${body}`));
}

const flawedOwner = (id: string, loc: { file: string; startLine: number }): boolean => {
  const fn = byId.get(id);
  return fn?.file === loc.file && loc.startLine >= fn.startLine && loc.startLine <= fn.endLine;
};
const flawedIds = new Set(
  graph.functions
    .filter((fn) => expected.vulnerabilities.some((v) => flawedOwner(fn.id, v.location)))
    .map((f) => f.id),
);
const result = score(final, expected);
const voted = score(
  yes.flatMap((v) => v.issues),
  expected,
);
process.stdout.write(
  [
    `Models: voters and final ${MODEL}; Jev ${JEV}. ${String(functions.length)} functions, ${String(flawedIds.size)} hold a planted problem.`,
    `Stage 1, Jev's top ${String(TOP)}: ${String(targets.filter((fn) => flawedIds.has(fn.id)).length)} of ${String(flawedIds.size)} flawed functions.`,
    `Stage 2, voters: ${String(yes.length)} of ${String(targets.length)} voted raise; their issues point at ${String(voted.found.length)}/${String(expected.vulnerabilities.length)} planted problems and ${String(voted.falseOnSafe.length)} look-alikes.`,
    `Stage 4, final review: found ${String(result.found.length)}/${String(expected.vulnerabilities.length)} (missed: ${result.missed.join(', ') || '-'}); look-alikes reported: ${result.falseOnSafe.join(', ') || '-'}; other: ${String(result.other)}.`,
    `Tokens (model calls): ${String(tokens)}; cost ${spent.toFixed(4)} USD.`,
  ].join('\n') + '\n',
);
