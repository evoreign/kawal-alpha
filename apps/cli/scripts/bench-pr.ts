// Pull-request review benchmark (ADR-016): does a model find the problems a change introduced, and
// does Kawal's report or more of the repository help? Not a test: it needs the network and a key and
// spends a little money. Run by hand against a git clone whose HEAD is the feature branch:
//
//   KAWAL_BENCH_MODEL=anthropic/claude-haiku-5.5 node --env-file=../../.env scripts/bench-pr.ts \
//     <clone> <base ref> <answers folder> <kawal scan --base json> [runs]
//
// Four arms, the same instruction in each. A: the diff and the full text of the changed files.
// B: A plus Kawal's report. C: A plus every other source file of the repository. D: C plus the report.
// Scored against the answer key: problems the change introduced (found), pre-existing problems that
// were reported anyway (not penalised, counted apart), correct look-alikes reported, other reports.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { renderReview, statusLine } from '@kawal/report';

import { parseIssues } from './bench-assist-lib.ts';
import type { ReportedIssue } from './bench-assist-lib.ts';

interface Span {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}
interface Answers {
  readonly vulnerabilities: { id: string; introducedBy: string; location: Span; source?: Span }[];
  readonly safe: { id: string; location: Span; changedIn?: string }[];
}

const MODEL = process.env.KAWAL_BENCH_MODEL;
const apiKey = process.env.OPENROUTER_API_KEY;
const [clone, baseRef, answersDir, scanFile, runsArg] = process.argv
  .slice(2)
  .filter((a) => a !== '--');
if (
  !apiKey ||
  !MODEL ||
  clone === undefined ||
  baseRef === undefined ||
  answersDir === undefined ||
  scanFile === undefined
) {
  process.stderr.write(
    'usage: OPENROUTER_API_KEY=... KAWAL_BENCH_MODEL=<id> bench-pr <clone> <base ref> <answers folder> <scan json> [runs]\n',
  );
  process.exit(2);
}
const RUNS = Number(runsArg ?? 3);
// An answer key may cover several pull requests (devset/marketplace-api): KAWAL_BENCH_BRANCH keeps
// only this branch's introduced problems and the look-alikes it touches or that sit in the base.
// KAWAL_BENCH_ARMS picks arms by letter (default ABCD; C and D cost about nine times more).
const BRANCH = process.env.KAWAL_BENCH_BRANCH;
const ARMS = process.env.KAWAL_BENCH_ARMS ?? 'ABCD';
const SLACK = 3;

const git = (...args: string[]): string =>
  execFileSync('git', ['-C', clone, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const fullKey = JSON.parse(readFileSync(path.join(answersDir, 'expected.json'), 'utf8')) as Answers;
const answers: Answers =
  BRANCH === undefined
    ? fullKey
    : {
        vulnerabilities: fullKey.vulnerabilities.filter(
          (v) => v.introducedBy === BRANCH || v.introducedBy === 'base',
        ),
        safe: fullKey.safe.filter((s) => s.changedIn === undefined || s.changedIn === BRANCH),
      };
const scan = JSON.parse(readFileSync(scanFile, 'utf8')) as Parameters<
  typeof renderReview
>[0]['result'];

const SOURCE = /\.(ts|sql|json|md)$/u;
const numbered = (file: string): string =>
  `=== ${file} ===\n${readFileSync(path.join(clone, file), 'utf8')
    .split('\n')
    .map((line, i) => `${String(i + 1).padStart(4)}  ${line}`)
    .join('\n')}`;
const changed = git('diff', '--name-only', '--diff-filter=d', `${baseRef}...HEAD`)
  .split('\n')
  .filter((f) => f !== '' && SOURCE.test(f));
const others = git('ls-files')
  .split('\n')
  .filter(
    (f) =>
      SOURCE.test(f) &&
      !changed.includes(f) &&
      !f.endsWith('package-lock.json') &&
      statSync(path.join(clone, f)).size < 80_000,
  );
const diff = git('diff', '-U8', `${baseRef}...HEAD`);
const report = renderReview({
  result: scan,
  label: 'pull request under review',
  generatedAt: 'bench',
  status: statusLine({ state: 'ai_off' }),
  maxChars: 40_000,
}).markdown;

const INSTRUCTION = `You are reviewing a pull request. Find real problems that this change introduces or makes reachable, including problems that come from how the changed code interacts with unchanged code: security flaws and logic mistakes where the code does something other than what it should. Do not report style, naming or missing tests. Do not report code that is correct. Do not report problems that exist only in code the change does not touch and does not affect.

Answer with ONLY a JSON array (no prose, no code fence). Each element: {"file": "<path as shown>", "line": <line number in the file as shown>, "problem": "<one sentence>"}. Use [] if you find nothing.`;

function prompt(withOthers: boolean, withReport: boolean): string {
  const parts = [
    INSTRUCTION,
    `<diff>\n${diff}\n</diff>`,
    `<changed_files>\n${changed.map(numbered).join('\n\n')}\n</changed_files>`,
  ];
  if (withOthers) {
    parts.push(`<other_files>\n${others.map(numbered).join('\n\n')}\n</other_files>`);
  }
  if (withReport) {
    parts.push(
      `A static analysis tool produced this report about the change. Its facts are reliable but its conclusions are not final; use it as a starting point and verify.\n\n<kawal_report>\n${report}\n</kawal_report>`,
    );
  }
  return parts.join('\n\n');
}

async function ask(
  text: string,
): Promise<{ text: string; inTok: number; outTok: number; cost: number; seconds: number }> {
  const started = Date.now();
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey ?? ''}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      messages: [{ role: 'user', content: text }],
    }),
  });
  if (!response.ok) {
    throw new Error(`Model ${String(response.status)}: ${(await response.text()).slice(0, 300)}`);
  }
  const body = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  };
  return {
    text: body.choices?.[0]?.message?.content ?? '',
    inTok: body.usage?.prompt_tokens ?? 0,
    outTok: body.usage?.completion_tokens ?? 0,
    cost: body.usage?.cost ?? 0,
    seconds: (Date.now() - started) / 1000,
  };
}

const near = (issue: ReportedIssue, span: Span): boolean =>
  issue.file === span.file &&
  issue.line >= span.startLine - SLACK &&
  issue.line <= span.endLine + SLACK;
const change = answers.vulnerabilities.filter((v) => v.introducedBy !== 'base');
const base = answers.vulnerabilities.filter((v) => v.introducedBy === 'base');

const arms: [string, string][] = (
  [
    ['A diff + changed files', () => prompt(false, false)],
    ['B A + report', () => prompt(false, true)],
    ['C A + rest of repo', () => prompt(true, false)],
    ['D C + report', () => prompt(true, true)],
  ] as [string, () => string][]
)
  .filter(([name]) => ARMS.includes(name[0] ?? ''))
  .map(([name, build]) => [name, build()]);
const rows = [
  `Model ${MODEL}; ${String(change.length)} problems introduced by the change, ${String(base.length)} pre-existing, ${String(answers.safe.length)} look-alikes. Prompt sizes (characters): ${arms.map(([n, p]) => `${n[0] ?? ''} ${String(p.length)}`).join(', ')}.`,
  '',
  '| Arm | Run | Introduced found | Pre-existing reported | Look-alikes reported | Other | Tokens in/out | Cost USD | Seconds |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
];
const foundEver = new Map<string, Set<string>>();
// How many runs found each problem, per arm.
const foundRuns = new Map<string, Map<string, number>>();
for (const [name, text] of arms) {
  for (let run = 1; run <= RUNS; run++) {
    const answer = await ask(text);
    const issues = parseIssues(answer.text);
    const hit = change.filter((v) =>
      issues.some((i) => near(i, v.location) || (v.source !== undefined && near(i, v.source))),
    );
    const pre = base.filter((v) => issues.some((i) => near(i, v.location)));
    // A report that hits a real problem belongs to it; a look-alike is reported only by another
    // report on its own lines exactly (look-alikes sit beside the real problems).
    const real = (i: ReportedIssue): boolean =>
      answers.vulnerabilities.some(
        (v) => near(i, v.location) || (v.source !== undefined && near(i, v.source)),
      );
    const onSafe = (i: ReportedIssue, s: Span): boolean =>
      i.file === s.file && i.line >= s.startLine && i.line <= s.endLine;
    const lookalikes = answers.safe.filter((s) =>
      issues.some((i) => !real(i) && onSafe(i, s.location)),
    );
    const other = issues.filter(
      (i) => !real(i) && !answers.safe.some((s) => onSafe(i, s.location)),
    ).length;
    const counts = foundRuns.get(name) ?? new Map<string, number>();
    for (const v of hit) {
      counts.set(v.id, (counts.get(v.id) ?? 0) + 1);
    }
    foundRuns.set(name, counts);
    foundEver.set(name, new Set([...(foundEver.get(name) ?? []), ...hit.map((v) => v.id)]));
    rows.push(
      `| ${name} | ${String(run)} | ${String(hit.length)}/${String(change.length)} | ${String(pre.length)}/${String(base.length)} | ${String(lookalikes.length)} | ${String(other)} | ${String(answer.inTok)}/${String(answer.outTok)} | ${answer.cost.toFixed(4)} | ${answer.seconds.toFixed(0)} |`,
    );
  }
}
rows.push('', 'Introduced problems found in at least one run, per arm:');
for (const [name] of arms) {
  rows.push(`- ${name}: ${String(foundEver.get(name)?.size ?? 0)}/${String(change.length)}`);
}
rows.push('', 'Runs that found each problem of this branch, per arm:');
const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
for (const [name] of arms) {
  rows.push(
    `- ${name}: ${change
      .filter((v) => v.introducedBy === branch)
      .map((v) => `${v.id} ${String(foundRuns.get(name)?.get(v.id) ?? 0)}/${String(RUNS)}`)
      .join('; ')}`,
  );
}
process.stdout.write(`${rows.join('\n')}\n`);
