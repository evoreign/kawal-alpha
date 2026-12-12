// Does a coding assistant do better with Kawal's report than without it? (FR-RPT-01, handoff 1h.)
// Not a test: it needs a model and the network, and it costs money. Run by hand:
//
//   OPENROUTER_API_KEY=... KAWAL_BENCH_MODEL=<model id> \
//     pnpm --filter @kawal/app-cli bench:assist -- js-ts/logic-bugs polyglot/shop
//
// For each fixture folder named (relative to fixtures/), it scans the fixture, renders the review
// report, then asks the model twice with the same instruction and the same code: (A) code alone,
// (B) code plus the report. Each answer is scored against the fixture's answer key (expected.json):
// seeded problems found, correct look-alikes wrongly reported, other reports, tokens and time.
// Read docs/EVALUATION.md before quoting any number: this is a single model, a single sample per
// arm, and a prompt-level stand-in for a full coding agent that opens files and runs tools.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { renderReview, statusLine } from '@kawal/report';

import { buildPrompt, parseIssues, score } from './bench-assist-lib.ts';
import type { Expected, SourceFile } from './bench-assist-lib.ts';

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

const FIXTURES = path.resolve(import.meta.dirname, '../../../fixtures');
const MAIN = path.resolve(import.meta.dirname, '../src/main.ts');
/** Source files are skipped past this much text in total, so a prompt stays small. */
const MAX_CHARS = 120_000;

const apiKey = process.env.OPENROUTER_API_KEY;
const model = process.env.KAWAL_BENCH_MODEL;
const folders = process.argv.slice(2).filter((arg) => arg !== '--');
if (apiKey === undefined || apiKey === '' || model === undefined || model === '') {
  process.stderr.write(
    'usage: OPENROUTER_API_KEY=... KAWAL_BENCH_MODEL=<model id> bench-assist <fixture folder>...\n',
  );
  process.exit(2);
}
if (folders.length === 0) {
  process.stderr.write('name at least one fixture folder, e.g. js-ts/logic-bugs\n');
  process.exit(2);
}

function sourceFiles(dir: string, relative = ''): SourceFile[] {
  const files: SourceFile[] = [];
  for (const entry of readdirSync(path.join(dir, relative), { withFileTypes: true })) {
    const rel = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git') {
        files.push(...sourceFiles(dir, rel));
      }
    } else if (
      /\.(ts|js|py|go|json|md|yaml|yml)$/u.test(entry.name) &&
      entry.name !== 'expected.json' &&
      statSync(path.join(dir, rel)).size < 60_000
    ) {
      files.push({ path: rel, content: readFileSync(path.join(dir, rel), 'utf8') });
    }
  }
  return files;
}

interface Answer {
  readonly text: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly seconds: number;
}

async function ask(prompt: string): Promise<Answer> {
  const started = Date.now();
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey ?? ''}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!response.ok) {
    throw new Error(
      `OpenRouter answered ${String(response.status)}: ${(await response.text()).slice(0, 300)}`,
    );
  }
  const body = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  return {
    text: body.choices?.[0]?.message?.content ?? '',
    promptTokens: body.usage?.prompt_tokens ?? 0,
    completionTokens: body.usage?.completion_tokens ?? 0,
    seconds: (Date.now() - started) / 1000,
  };
}

const rows: string[] = [
  '| Fixture | Arm | Found | Missed | Look-alikes reported | Other | Tokens in/out | Seconds |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
];
for (const folder of folders) {
  const dir = path.join(FIXTURES, folder);
  // A held-out app keeps its answers beside it (`<name>.answers/`), out of the scanned folder.
  const answers = existsSync(`${dir}.answers`) ? `${dir}.answers` : dir;
  const expected = JSON.parse(
    readFileSync(path.join(answers, 'expected.json'), 'utf8'),
  ) as Expected;
  let files = sourceFiles(dir);
  let used = 0;
  files = files.filter((file) => (used += file.content.length) <= MAX_CHARS);
  const scanJson = scanOutput([MAIN, 'scan', dir]);
  const { markdown } = renderReview({
    result: JSON.parse(scanJson) as Parameters<typeof renderReview>[0]['result'],
    label: folder,
    generatedAt: 'bench',
    status: statusLine({ state: 'ai_off' }),
    maxChars: 30_000,
  });
  for (const [arm, prompt] of [
    ['A (code only)', buildPrompt(files)],
    ['B (code + report)', buildPrompt(files, markdown)],
  ] as const) {
    const answer = await ask(prompt);
    const result = score(parseIssues(answer.text), expected);
    rows.push(
      `| ${folder} | ${arm} | ${String(result.found.length)}/${String(expected.vulnerabilities.length)} | ${result.missed.join(', ') || '-'} | ${result.falseOnSafe.join(', ') || '-'} | ${String(result.other)} | ${String(answer.promptTokens)}/${String(answer.completionTokens)} | ${answer.seconds.toFixed(1)} |`,
    );
  }
}
process.stdout.write(`Model: ${model}\n\n${rows.join('\n')}\n`);
