// Can Jev tell the functions with planted problems from their correct look-alikes? (ADR-016, step 5)
// Not a test: it needs the network and a key, and spends a little money. Run by hand:
//
//   node --env-file=../../.env scripts/bench-jev.ts ../../../heldout/inventory-api
//
// The app is scanned, one "fact card" is built by code for each function in the call graph, and Jev
// (the decisions model typesafe/jev-1.14) is asked one yes/no question about each, twice: with the
// card alone, and with the card plus the function's code. The answer is a probability. A function
// is "flawed" when the answer key places a planted problem inside it; the others are the rest,
// including the correct look-alikes. Reported: the mean probability of each group, the chance that
// a random flawed function outscores a random other one (AUC), and how many flawed functions are in
// the top 10. The answer key is read only to score; nothing here is tuned against it.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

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
interface Span {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}
interface Expected {
  readonly vulnerabilities: { id: string; location: Span }[];
  readonly safe: { id: string; location: Span }[];
}

const MODEL = process.env.KAWAL_JEV_MODEL ?? 'typesafe/jev-1.14';
const QUESTION =
  'Does this function look like it could contain a security flaw or a logic mistake that a reviewer should examine closely? Answer yes only when the state gives a specific reason, such as untrusted input reaching a dangerous call, a missing or wrong access check, or a calculation or state change that may not match its purpose.';
const MAIN = path.resolve(import.meta.dirname, '../src/main.ts');
const apiKey = process.env.OPENROUTER_API_KEY;
const dir = process.argv.slice(2).find((arg) => arg !== '--');
if (apiKey === undefined || apiKey === '' || dir === undefined) {
  process.stderr.write('usage: OPENROUTER_API_KEY=... bench-jev <app folder>\n');
  process.exit(2);
}
const appDir = path.resolve(dir);
const answersDir = existsSync(`${appDir}.answers`) ? `${appDir}.answers` : appDir;
const expected = JSON.parse(
  readFileSync(path.join(answersDir, 'expected.json'), 'utf8'),
) as Expected;
const scan = JSON.parse(scanOutput([MAIN, 'scan', appDir])) as Scan;
const graph = scan.facts?.callGraph;
if (graph === undefined) {
  throw new Error('the scan has no call graph');
}

const names = new Map(graph.functions.map((f) => [f.id, f.name]));
const inside = (span: Span, fn: Fn): boolean =>
  span.file === fn.file && span.startLine >= fn.startLine && span.startLine <= fn.endLine;
/** The innermost function containing a place, so a callback does not count for its parent. */
const owner = (span: Span): Fn | undefined =>
  graph.functions.filter((fn) => inside(span, fn)).toSorted((a, b) => b.startLine - a.startLine)[0];
const flawed = new Set(
  expected.vulnerabilities.map((v) => owner(v.location)?.id).filter((id) => id !== undefined),
);

function card(fn: Fn): string {
  const entry = graph?.entries.find((e) => e.function === fn.id);
  const callers = [
    ...new Set((graph?.calls ?? []).filter((c) => c.to === fn.id).map((c) => c.from)),
  ]
    .map((id) => names.get(id) ?? '?')
    .slice(0, 6);
  const callees = [
    ...new Set((graph?.calls ?? []).filter((c) => c.from === fn.id).map((c) => c.to)),
  ]
    .map((id) => names.get(id) ?? '?')
    .slice(0, 6);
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
      : `It handles ${entry.method} ${entry.path}; guards: ${entry.guards.join(', ') || 'none'}; ${entry.public ? 'marked public' : 'not marked public'}.`,
    `Called by: ${callers.join(', ') || 'no known callers'}.`,
    `Calls: ${callees.join(', ') || 'no known calls'}.`,
    found.length === 0
      ? 'Static analysis found nothing in it.'
      : `Static analysis found: ${found.map((f) => `${f.title} (${f.tier})`).join('; ')}.`,
  ].join('\n');
}

function code(fn: Fn): string {
  const lines = readFileSync(path.join(appDir, fn.file), 'utf8').split('\n');
  return lines
    .slice(fn.startLine - 1, fn.endLine)
    .map((line, i) => `${String(fn.startLine + i).padStart(4)}  ${line}`)
    .join('\n');
}

async function ask(state: string): Promise<{ p: number; cost: number }> {
  const response = await fetch('https://openrouter.ai/api/alpha/decisions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey ?? ''}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      state,
      questions: { review: { type: 'noul', instructions: QUESTION } },
    }),
  });
  if (!response.ok) {
    throw new Error(
      `Jev answered ${String(response.status)}: ${(await response.text()).slice(0, 200)}`,
    );
  }
  const body = (await response.json()) as {
    answers: { review: { noul: number } };
    usage?: { cost?: number };
  };
  return { p: body.answers.review.noul, cost: body.usage?.cost ?? 0 };
}

// Functions with no body worth judging (one-liners) are still asked; nothing is filtered by name.
const functions = graph.functions.toSorted((a, b) => (a.id < b.id ? -1 : 1));
let spent = 0;
const out: string[] = [
  `Model ${MODEL}; ${String(functions.length)} functions, ${String(flawed.size)} contain a planted problem.`,
  '',
  '| State | Mean (flawed) | Mean (others) | AUC | Flawed in top 10 |',
  '| --- | --- | --- | --- | --- |',
];
for (const [label, build] of [
  ['fact card only', (fn: Fn) => card(fn)],
  ['fact card + code', (fn: Fn) => `${card(fn)}\n\nCode:\n${code(fn)}`],
] as const) {
  const scores: { fn: Fn; p: number }[] = [];
  for (let i = 0; i < functions.length; i += 4) {
    const batch = functions.slice(i, i + 4);
    const answers = await Promise.all(batch.map((fn) => ask(build(fn))));
    batch.forEach((fn, j) => {
      scores.push({ fn, p: answers[j]?.p ?? 0 });
      spent += answers[j]?.cost ?? 0;
    });
  }
  const yes = scores.filter((s) => flawed.has(s.fn.id)).map((s) => s.p);
  const no = scores.filter((s) => !flawed.has(s.fn.id)).map((s) => s.p);
  const mean = (xs: number[]) =>
    (xs.reduce((a, b) => a + b, 0) / Math.max(xs.length, 1)).toFixed(2);
  let wins = 0;
  for (const a of yes) {
    for (const b of no) {
      wins += a > b ? 1 : a === b ? 0.5 : 0;
    }
  }
  const auc = (wins / Math.max(yes.length * no.length, 1)).toFixed(2);
  const top = scores.toSorted((a, b) => b.p - a.p).slice(0, 10);
  out.push(
    `| ${label} | ${mean(yes)} | ${mean(no)} | ${auc} | ${String(top.filter((s) => flawed.has(s.fn.id)).length)} |`,
  );
}
process.stdout.write(`${out.join('\n')}\n\nCost: ${spent.toFixed(4)} USD\n`);
