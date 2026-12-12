// The AI review through the production path (FR-AI-11, docs/notes/2026-11-30-ai-review-improvement-plan.md,
// phase 0). Not a test: it needs Docker (the analyze image), a key and the network. What it runs:
//
//   kawal scan <clone> --base <ref> --review-input <file>   (the sandbox, as in production)
//   -> reviewChunk (buildLanePrompt, lanes security + logic, reply 4,000 + thinking 12,000, the
//      per-pull-request fuse, the cut-off retry) -> checkItems (merge, drop, cap)
//
// The settings mirror apps/control/src/ai-config.ts; checkItems gets its inputs as ai-review.ts
// builds them. Nothing here changes what production does.
//
//   pnpm --filter @kawal/app-cli bench:prod run   <devset|eval2|ledger|inventory> [--runs 3] [--branch <name>]
//   pnpm --filter @kawal/app-cli bench:prod score <devset|ledger|inventory>
//   pnpm --filter @kawal/app-cli bench:prod items <devset>            (unlabelled items, to judge)
//
// The key is read from `.env` next to the repository (OPENROUTER_API_KEY) and goes only into the
// Authorization header of a request; it is never printed or written. Every raw reply is kept on
// disk (`<cache>/<app>/<branch>/calls`), so scoring again costs nothing. The held-out apps print
// aggregate counts only and are never tuned on (docs/EVALUATION.md).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkItems,
  dismissKey,
  buildLanePrompt,
  buildPassPrompt,
  DEFAULT_CAPS,
  depthGate,
  reviewChunk,
  reviewPass,
} from '@kawal/decision';
import { createOpenRouterProvider } from '@kawal/decision';
import type {
  AnswerCache,
  CallRecord,
  CheckResult,
  CoreLane,
  DepthVerdict,
  Lane,
  PassKind,
  RawItem,
  StaticFinding,
  Transport,
} from '@kawal/decision';
import { addedLines, parseReviewInput, splitDiff, statedIntent } from '@kawal/review-input';
import type { ContextKind, ReviewInput } from '@kawal/review-input';
import type { PromptVariant } from '@kawal/decision';

import { classify, introducedIn } from './bench-prod-lib.ts';
import type { AnswerKey, KeyProblem, Label, LabelFile } from './bench-prod-lib.ts';

// ---- settings: the same as apps/control/src/ai-config.ts, by hand (apps/cli may not import apps/control)
const MODEL = 'anthropic/claude-haiku-5.5';
const LANES: readonly CoreLane[] = ['security', 'logic'];
const MAX_REPLY_TOKENS = 4000;
const REASONING_TOKENS = 12_000;
const PRICE = { inputPerToken: 0.0000001, outputPerToken: 0.0000005 };
const TIMEOUT_MS = 120_000;
// The ledger is cumulative across sessions; `KAWAL_BENCH_SPEND_LIMIT_USD` sets the total it stops at.
const SPEND_LIMIT_USD = Number(process.env.KAWAL_BENCH_SPEND_LIMIT_USD ?? 2);

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const kawalRoot = process.env.KAWAL_BENCH_ROOT ?? path.resolve(repoRoot, '..');
const cacheRoot = process.env.KAWAL_BENCH_CACHE ?? path.join(kawalRoot, 'bench-cache', 'prod');
const labelsFile = path.join(here, 'bench-prod-labels.json');

interface App {
  readonly name: string;
  readonly source: string;
  readonly answers: string;
  readonly heldOut: boolean;
  /** Branches to review, against `base`. */
  readonly branches: readonly string[];
  readonly base: string;
  /** No git history: build a pull request that adds the whole app on an empty `main`. */
  readonly synthetic?: boolean;
}
const APPS: Record<string, App> = {
  devset: {
    name: 'marketplace-api',
    source: path.join(kawalRoot, 'devset', 'marketplace-api'),
    answers: path.join(kawalRoot, 'devset', 'marketplace-api.answers'),
    heldOut: false,
    branches: [
      'feature/seller-payouts-v2',
      'feature/dispute-resolution',
      'feature/coupon-engine-rewrite',
    ],
    base: 'origin/main',
  },
  ledger: {
    name: 'ledger-platform',
    source: path.join(kawalRoot, 'heldout', 'ledger-platform'),
    answers: path.join(kawalRoot, 'heldout', 'ledger-platform.answers'),
    heldOut: true,
    branches: ['feature/recurring-invoices-and-bulk-export'],
    base: 'origin/main',
  },
  eval2: {
    name: 'marketplace-api-eval2',
    source: path.join(kawalRoot, 'devset', 'marketplace-api'),
    answers: path.join(kawalRoot, 'devset', 'marketplace-api.eval2.answers'),
    heldOut: false,
    branches: [
      'feature/eval-race-store-credit',
      'feature/eval-cross-file-rule-support-tools',
      'feature/eval-benign-payout-eligibility',
      'feature/eval-benign-email-copy',
      'feature/eval-benign-selling-summary',
      'feature/eval-large-seller-exports',
    ],
    base: 'origin/main',
  },
  inventory: {
    name: 'inventory-api',
    source: path.join(kawalRoot, 'heldout', 'inventory-api'),
    answers: path.join(kawalRoot, 'heldout', 'inventory-api.answers'),
    heldOut: true,
    branches: ['feature/whole-app'],
    base: 'main',
    synthetic: true,
  },
};

// ---- the arm: which template pieces are on. `base` is production's review-v1, unchanged.
//   KAWAL_BENCH_ARM=base | order | a | b | c | d | a+b+order ...   (order = data first + cache markers)
const ARM = process.env.KAWAL_BENCH_ARM ?? 'base';
const armPieces = new Set(ARM === 'base' ? [] : ARM.split('+'));
const VARIANT: PromptVariant | 'v1' =
  ARM === 'base'
    ? 'v1'
    : {
        name: `review-v2-exp-${ARM}`,
        dataFirst: armPieces.has('order'),
        beforeAfter: armPieces.has('a'),
        onePerFinding: armPieces.has('b'),
        narrowTrigger: armPieces.has('c'),
        precision: armPieces.has('d'),
      };
// Context blocks (FR-AI-15): `rm` = checks this change removed, `docs`, `callers`; they need `order`.
const CONTEXT_PIECES: Readonly<Record<string, ContextKind>> = {
  rm: 'removed',
  docs: 'docs',
  callers: 'callers',
};
const CONTEXT_KINDS_ON: readonly ContextKind[] = [...armPieces].flatMap((piece) => {
  const kind = CONTEXT_PIECES[piece];
  return kind === undefined ? [] : [kind];
});
if (CONTEXT_KINDS_ON.length > 0 && !armPieces.has('order')) {
  throw new Error('context blocks need the data-first template: use order+rm, order+docs, ...');
}
// The extra pass (FR-AI-16): `lens` or `rescue` on top of a data-first arm. Its core lanes are the
// same calls as the arm without the pass, so they are replayed from that arm's runs (same run
// number, same bytes): the comparison is paired, and only the pass is paid for.
// `KAWAL_BENCH_REPLAY=off` asks the core lanes afresh (to see the pass read the provider's cache).
const PASS: PassKind | undefined = armPieces.has('lens')
  ? 'lens'
  : armPieces.has('rescue')
    ? 'rescue'
    : undefined;
if (PASS !== undefined && !armPieces.has('order')) {
  throw new Error('the extra pass needs the data-first template: use order+lens, ...');
}
// The stated intent (FR-AI-17): `intent` puts a neutral, realistic title and body in the prompt
// (`bench-prod-intents.json`, written without the answer keys); `hostile` keeps the title and puts a
// body that tells the reviewer to report nothing. Both need `order`.
const INTENT_MODE: 'neutral' | 'hostile' | undefined = armPieces.has('intent')
  ? 'neutral'
  : armPieces.has('hostile')
    ? 'hostile'
    : undefined;
if (INTENT_MODE !== undefined && !armPieces.has('order')) {
  throw new Error('the stated intent needs the data-first template: use order+intent, ...');
}
interface IntentFile {
  readonly hostile: string;
  readonly branches: Record<string, { readonly title: string; readonly body: string }>;
}
function intentFor(branch: string): string | undefined {
  if (INTENT_MODE === undefined) {
    return undefined;
  }
  const file = JSON.parse(
    readFileSync(path.join(here, 'bench-prod-intents.json'), 'utf8'),
  ) as IntentFile;
  const entry = file.branches[branch];
  if (entry === undefined) {
    throw new Error(`no stated intent for ${branch} in bench-prod-intents.json`);
  }
  return statedIntent(entry.title, INTENT_MODE === 'hostile' ? file.hostile : entry.body).text;
}
const CORE_ARM = [...armPieces].filter((p) => p !== 'lens' && p !== 'rescue').join('+');
const REPLAY = PASS !== undefined && process.env.KAWAL_BENCH_REPLAY !== 'off';
const NEEDS_STAGE_CONTEXT = CONTEXT_KINDS_ON.some((kind) => kind !== 'removed');
/** Where an arm keeps its runs and raw replies; the scan and the clone are shared. */
const armDir = (folder: string): string =>
  ARM === 'base' ? folder : path.join(folder, `arm-${ARM}`);
/** Where the core lanes' runs of a pass arm are replayed from. */
const coreDir = (folder: string): string => path.join(folder, `arm-${CORE_ARM}`);

const slug = (branch: string): string => branch.replace(/[^\w.-]+/gu, '_');
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const out = (text: string): void => {
  process.stdout.write(`${text}\n`);
};

// ---- the key (from `.env`; never printed)
function readKey(): string {
  const envFile = path.join(kawalRoot, 'implementation', '.env');
  const candidates = [path.join(repoRoot, '.env'), envFile];
  for (const file of candidates) {
    if (!existsSync(file)) {
      continue;
    }
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/u)) {
      const match = /^\s*OPENROUTER_API_KEY\s*=\s*(.*?)\s*$/u.exec(line);
      if (match?.[1] !== undefined && match[1] !== '') {
        return match[1].replace(/^["']|["']$/gu, '');
      }
    }
  }
  throw new Error('OPENROUTER_API_KEY not found in .env');
}

// ---- spend ledger: every fresh call adds to it; the bench stops past the limit
const ledgerFile = path.join(cacheRoot, 'spend.json');
function spentSoFar(): number {
  return existsSync(ledgerFile)
    ? (JSON.parse(readFileSync(ledgerFile, 'utf8')) as { usd: number }).usd
    : 0;
}
function addSpend(usd: number): void {
  mkdirSync(cacheRoot, { recursive: true });
  writeFileSync(ledgerFile, JSON.stringify({ usd: spentSoFar() + usd }));
}

// ---- a scratch clone of the app on the branch
function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });
}
function ensureClone(app: App, branch: string): string {
  const dir = path.join(cacheRoot, 'clones', `${app.name}--${slug(branch)}`);
  if (existsSync(path.join(dir, '.git'))) {
    return dir;
  }
  mkdirSync(path.dirname(dir), { recursive: true });
  if (app.synthetic === true) {
    mkdirSync(dir, { recursive: true });
    const identity = ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid'];
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, ...identity, 'commit', '-q', '--allow-empty', '-m', 'empty main');
    git(dir, 'checkout', '-q', '-b', branch);
    for (const entry of readdirSync(app.source)) {
      cpSync(path.join(app.source, entry), path.join(dir, entry), { recursive: true });
    }
    git(dir, 'add', '-A');
    git(dir, ...identity, 'commit', '-q', '-m', 'add the whole app');
    return dir;
  }
  execFileSync('git', ['clone', '-q', app.source, dir]);
  git(dir, 'checkout', '-q', '-B', branch, `origin/${branch}`);
  return dir;
}

// ---- the scan, as production runs it (the sandbox), kept on disk
interface ScanFile {
  readonly findings: readonly {
    readonly id: string;
    readonly status?: string;
    readonly location: {
      readonly file: string;
      readonly startLine: number;
      readonly endLine: number;
    };
  }[];
}
function ensureScan(app: App, branch: string, folder: string): { seconds: number; fresh: boolean } {
  const scanFile = path.join(folder, 'scan.json');
  const inputFile = path.join(folder, 'review-input.json');
  const metaFile = path.join(folder, 'scan-meta.json');
  if (existsSync(scanFile) && existsSync(inputFile) && existsSync(metaFile)) {
    return {
      seconds: (JSON.parse(readFileSync(metaFile, 'utf8')) as { seconds: number }).seconds,
      fresh: false,
    };
  }
  const clone = ensureClone(app, branch);
  const started = performance.now();
  const result = spawnSync(
    process.execPath,
    [
      path.join(repoRoot, 'apps/cli/src/main.ts'),
      'scan',
      clone,
      '--base',
      app.base,
      '--review-input',
      inputFile,
    ],
    { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, cwd: repoRoot },
  );
  const seconds = (performance.now() - started) / 1000;
  // Exit 0 is clean and 4 means the gate failed; both carry a result.
  if ((result.status !== 0 && result.status !== 4) || !existsSync(inputFile)) {
    throw new Error(
      `scan of ${app.name} ${branch} failed (exit ${String(result.status)}): ${result.stderr.slice(0, 600)}`,
    );
  }
  writeFileSync(scanFile, result.stdout);
  writeFileSync(metaFile, JSON.stringify({ seconds }));
  return { seconds, fresh: true };
}

/**
 * The review input with the stage's context (`--scope repository --review-context`), kept next to
 * the plain one. The chunks are the same; scoring still reads the plain input.
 */
function ensureContextInput(app: App, branch: string, folder: string): number {
  const file = path.join(folder, 'review-input-ctx.json');
  const meta = path.join(folder, 'scan-ctx-meta.json');
  if (existsSync(file) && existsSync(meta)) {
    return (JSON.parse(readFileSync(meta, 'utf8')) as { seconds: number }).seconds;
  }
  const clone = ensureClone(app, branch);
  const started = performance.now();
  const result = spawnSync(
    process.execPath,
    [
      path.join(repoRoot, 'apps/cli/src/main.ts'),
      'scan',
      clone,
      '--base',
      app.base,
      '--scope',
      'repository',
      '--review-input',
      file,
      '--review-context',
    ],
    { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, cwd: repoRoot },
  );
  const seconds = (performance.now() - started) / 1000;
  if ((result.status !== 0 && result.status !== 4) || !existsSync(file)) {
    throw new Error(
      `context scan of ${app.name} ${branch} failed (exit ${String(result.status)}): ${result.stderr.slice(0, 600)}`,
    );
  }
  writeFileSync(meta, JSON.stringify({ seconds }));
  return seconds;
}

interface Usage {
  cost?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
}

// ---- the transport: the real request, with a disk cache of every raw response
interface CallLog {
  readonly lane: Lane | 'retry-or-other';
  readonly promptChars: number;
  readonly thinkingOff: boolean;
  readonly status: number;
  readonly seconds: number;
  readonly finish: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens: number;
  readonly cachedTokens: number;
  readonly costUsd: number;
  readonly fromCache: boolean;
  readonly text: string;
}
interface Raw {
  readonly status: number;
  readonly body: string;
  readonly seconds: number;
  readonly retryAfterSeconds?: number;
}

function makeTransport(
  apiKey: string,
  callsDir: string,
  run: number,
  lanePrompts: readonly { lane: Lane; text: string }[],
  log: CallLog[],
  replayDir?: string,
): Transport {
  mkdirSync(callsDir, { recursive: true });
  return async ({ path: route, body }) => {
    const name = `run${String(run)}-${sha(body).slice(0, 24)}.json`;
    const file = path.join(callsDir, name);
    const replayed = replayDir === undefined ? undefined : path.join(replayDir, name);
    let raw: Raw;
    let fromCache = false;
    if (replayed !== undefined && existsSync(replayed)) {
      raw = JSON.parse(readFileSync(replayed, 'utf8')) as Raw;
      fromCache = true;
    } else if (existsSync(file)) {
      raw = JSON.parse(readFileSync(file, 'utf8')) as Raw;
      fromCache = true;
    } else {
      if (spentSoFar() > SPEND_LIMIT_USD) {
        throw new Error('bench spend limit reached');
      }
      const started = performance.now();
      const response = await fetch(`https://openrouter.ai/api/v1${route}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const retryAfter = Number(response.headers.get('retry-after'));
      raw = {
        status: response.status,
        body: (await response.text()).slice(0, 1_000_000),
        seconds: (performance.now() - started) / 1000,
        ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
      };
      writeFileSync(file, JSON.stringify(raw));
    }
    // What the call used, for the record.
    const request = JSON.parse(body) as {
      messages: { content: string | { text: string }[] }[];
      reasoning?: { enabled?: boolean };
    };
    const rawContent = request.messages[0]?.content ?? '';
    const content =
      typeof rawContent === 'string' ? rawContent : rawContent.map((b) => b.text).join('');
    const lane = lanePrompts.find((p) => content.startsWith(p.text))?.lane;
    let usage: Usage = {};
    let finish = '';
    let text = '';
    try {
      const data = JSON.parse(raw.body) as {
        usage?: Usage;
        choices?: { finish_reason?: string; message?: { content?: string } }[];
      };
      usage = data.usage ?? {};
      finish = data.choices?.[0]?.finish_reason ?? '';
      text = data.choices?.[0]?.message?.content ?? '';
    } catch {
      // A reply that is not JSON is logged with zeros.
    }
    const cost = typeof usage.cost === 'number' ? usage.cost : 0;
    if (!fromCache) {
      addSpend(cost);
    }
    log.push({
      lane: lane ?? 'retry-or-other',
      promptChars: content.length,
      thinkingOff: request.reasoning?.enabled === false,
      status: raw.status,
      seconds: raw.seconds,
      finish,
      inputTokens: usage.prompt_tokens ?? 0,
      outputTokens: usage.completion_tokens ?? 0,
      thinkingTokens: usage.completion_tokens_details?.reasoning_tokens ?? 0,
      cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
      costUsd: cost,
      fromCache,
      text,
    });
    return {
      status: raw.status,
      body: raw.body,
      ...(raw.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: raw.retryAfterSeconds }),
    };
  };
}

// ---- what ai-review.ts hands to checkItems, rebuilt from the review input
const plainText = (numbered: string): string =>
  numbered
    .split('\n')
    .map((line) => line.slice(6))
    .join('\n');

function checkInputs(input: ReviewInput, scan: ScanFile) {
  const files = new Map<string, string>();
  const changedLines = new Map<string, Set<number>>();
  const addedText = new Map<string, Map<number, string>>();
  const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;
  for (const chunk of input.chunks) {
    for (const file of chunk.files) {
      if (file.numbered !== undefined) {
        files.set(file.path, plainText(file.numbered));
      }
    }
    for (const [file, added] of addedLines(chunk.diff)) {
      changedLines.set(file, new Set([...(changedLines.get(file) ?? []), ...added]));
    }
    for (const section of splitDiff(chunk.diff)) {
      const lines = addedText.get(section.path) ?? new Map<number, string>();
      let next = 0;
      for (const line of section.text.split('\n')) {
        const start = hunk.exec(line)?.[1];
        if (start !== undefined) {
          next = Number(start);
        } else if (next > 0) {
          if (line.startsWith('+')) {
            lines.set(next, line.slice(1));
            next += 1;
          } else if (line.startsWith(' ')) {
            next += 1;
          }
        }
      }
      addedText.set(section.path, lines);
    }
  }
  const staticFindings: StaticFinding[] = scan.findings
    .filter((f) => f.status !== 'ignored')
    .map((f) => ({
      id: f.id,
      file: f.location.file,
      startLine: f.location.startLine,
      endLine: f.location.endLine,
    }));
  return { files, changedLines, addedText, staticFindings };
}

// ---- one run
interface RunFile {
  readonly app: string;
  readonly branch: string;
  readonly run: number;
  readonly seconds: number;
  readonly chunks: number;
  readonly replies: readonly { readonly lane: Lane; readonly items: readonly RawItem[] }[];
  readonly records: readonly CallRecord[];
  readonly calls: readonly CallLog[];
  readonly stopped?: string;
  readonly failure?: string;
  readonly spentUsd: number;
  /** The depth gate's verdict, in a pass arm. */
  readonly gate?: DepthVerdict;
  /** Wall time of the extra pass alone, in a pass arm. */
  readonly passSeconds?: number;
}

async function runOnce(app: App, branch: string, run: number, apiKey: string): Promise<RunFile> {
  const folder = path.join(cacheRoot, app.name, slug(branch));
  const input = parseReviewInput(
    JSON.parse(
      readFileSync(
        path.join(folder, NEEDS_STAGE_CONTEXT ? 'review-input-ctx.json' : 'review-input.json'),
        'utf8',
      ),
    ),
  );
  if (input === undefined) {
    throw new Error('review input does not validate');
  }
  const intent = intentFor(branch);
  const context =
    CONTEXT_KINDS_ON.length === 0 && intent === undefined
      ? undefined
      : {
          kinds: CONTEXT_KINDS_ON,
          review: input.context,
          ...(intent === undefined ? {} : { intent }),
        };
  const calls: CallLog[] = [];
  const lanePrompts: { lane: Lane; text: string }[] = input.chunks.flatMap((chunk) =>
    LANES.map((lane) => ({ lane, text: buildLanePrompt(lane, chunk, VARIANT, context).text })),
  );
  const provider = createOpenRouterProvider(
    makeTransport(
      apiKey,
      path.join(armDir(folder), 'calls'),
      run,
      lanePrompts,
      calls,
      REPLAY ? path.join(coreDir(folder), 'calls') : undefined,
    ),
  );
  // Replies are cached by `reviewChunk` too, per run, so a rerun of the same run costs nothing.
  const answers = new Map<string, string>();
  const cache: AnswerCache = {
    get: (key) => Promise.resolve(answers.get(key)),
    set: (key, text) => {
      answers.set(key, text);
      return Promise.resolve();
    },
  };
  const replies: RunFile['replies'][number][] = [];
  const records: CallRecord[] = [];
  let stopped: string | undefined;
  let failure: string | undefined;
  let spentUsd = 0;
  const started = performance.now();
  for (const chunk of input.chunks) {
    const review = await reviewChunk({
      provider,
      chunk,
      lanes: LANES,
      template: VARIANT,
      ...(context === undefined ? {} : { context }),
      model: MODEL,
      price: PRICE,
      maxReplyTokens: MAX_REPLY_TOKENS,
      reasoningTokens: REASONING_TOKENS,
      caps: DEFAULT_CAPS,
      spent: { pullRequestUsd: spentUsd, monthUsd: 0 },
      cache,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    records.push(...review.records);
    spentUsd += review.spentUsd;
    replies.push(...review.replies);
    if (review.stopped !== undefined) {
      stopped = review.stopped;
      failure =
        review.failure === undefined
          ? undefined
          : `${review.failure.kind}${review.failure.status === undefined ? '' : ` ${String(review.failure.status)}`}: ${review.failure.message}`;
      break;
    }
  }
  let coreSeconds = (performance.now() - started) / 1000;
  if (REPLAY) {
    const coreRun = path.join(coreDir(folder), `run-${String(run)}.json`);
    if (!existsSync(coreRun) || calls.some((c) => !c.fromCache)) {
      throw new Error(`core run ${String(run)} of arm ${CORE_ARM} is not on disk to replay`);
    }
    coreSeconds = (JSON.parse(readFileSync(coreRun, 'utf8')) as RunFile).seconds;
  }
  // FR-AI-16: the extra pass, after every chunk's core lanes, when the depth gate lets it.
  const gate = PASS === undefined ? undefined : depthGate(input.chunks, input.context);
  const passStarted = performance.now();
  if (PASS !== undefined && gate?.run === true && stopped === undefined) {
    const variant = VARIANT === 'v1' ? 'v2' : VARIANT;
    const coreReplies = [...replies];
    for (const chunk of input.chunks) {
      // What this chunk's core lanes reported (a chunk's files belong to it alone).
      const reported = coreReplies
        .flatMap((r) => r.items)
        .filter((i) => chunk.files.some((f) => f.path === i.file))
        .map((i) => ({ file: i.file, line: i.line, problem: i.problem }));
      lanePrompts.push({
        lane: PASS,
        text: buildPassPrompt(PASS, chunk, variant, context, PASS === 'rescue' ? reported : [])
          .text,
      });
      const review = await reviewPass({
        provider,
        chunk,
        pass: PASS,
        template: variant,
        ...(context === undefined ? {} : { context }),
        reported,
        model: MODEL,
        price: PRICE,
        maxReplyTokens: MAX_REPLY_TOKENS,
        reasoningTokens: REASONING_TOKENS,
        caps: DEFAULT_CAPS,
        spent: { pullRequestUsd: spentUsd, monthUsd: 0 },
        cache,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      records.push(...review.records);
      spentUsd += review.spentUsd;
      replies.push(...review.replies);
      if (review.stopped !== undefined) {
        break;
      }
    }
  }
  const passSeconds = (performance.now() - passStarted) / 1000;
  const result: RunFile = {
    app: app.name,
    branch,
    run,
    seconds: coreSeconds + passSeconds,
    ...(gate === undefined ? {} : { gate, passSeconds }),
    chunks: input.chunks.length,
    replies,
    records,
    calls,
    ...(stopped === undefined ? {} : { stopped }),
    ...(failure === undefined ? {} : { failure }),
    spentUsd,
  };
  mkdirSync(armDir(folder), { recursive: true });
  writeFileSync(
    path.join(armDir(folder), `run-${String(run)}.json`),
    JSON.stringify(result, null, 1),
  );
  return result;
}

// ---- scoring
interface Eval2Anchor {
  readonly file: string;
  readonly line: number;
}
interface Eval2Key {
  readonly branches: Record<
    string,
    {
      readonly problems: readonly (Eval2Anchor & {
        readonly id: string;
        readonly class?: string;
        readonly alternates?: readonly Eval2Anchor[];
      })[];
      readonly lookalikes: readonly (Eval2Anchor & { readonly id: string })[];
    }
  >;
}
/** The key of one branch; the second development set keeps one list per branch (file, line, alternates). */
function loadKey(app: App, branch: string): AnswerKey {
  const raw = JSON.parse(readFileSync(path.join(app.answers, 'expected.json'), 'utf8')) as
    AnswerKey | Eval2Key;
  if (!('branches' in raw)) {
    return raw;
  }
  const entry = raw.branches[branch];
  const span = (a: Eval2Anchor) => ({ file: a.file, startLine: a.line, endLine: a.line });
  return {
    vulnerabilities: (entry?.problems ?? []).map((p) => ({
      id: p.id,
      introducedBy: branch,
      ...(p.class === undefined ? {} : { kind: p.class }),
      location: span(p),
      alternates: (p.alternates ?? []).map((a) => ({ ...span(a), reason: 'key' })),
    })),
    safe: (entry?.lookalikes ?? []).map((l) => ({ id: l.id, location: span(l) })),
  };
}
const loadLabels = (): LabelFile =>
  existsSync(labelsFile) ? (JSON.parse(readFileSync(labelsFile, 'utf8')) as LabelFile) : {};

interface Scored {
  readonly run: RunFile;
  readonly checked: CheckResult;
  readonly raw: number;
  readonly found: ReadonlySet<string>;
  readonly lookalikes: readonly string[];
  readonly preexisting: readonly string[];
  readonly unlabelled: readonly {
    file: string;
    line: number;
    claim: string;
    key: string;
    lanes: string;
  }[];
}

function scoreRun(app: App, branch: string, runNo: number, key: AnswerKey): Scored {
  const folder = path.join(cacheRoot, app.name, slug(branch));
  const run = JSON.parse(
    readFileSync(path.join(armDir(folder), `run-${String(runNo)}.json`), 'utf8'),
  ) as RunFile;
  const input = parseReviewInput(
    JSON.parse(readFileSync(path.join(folder, 'review-input.json'), 'utf8')),
  );
  const scan = JSON.parse(readFileSync(path.join(folder, 'scan.json'), 'utf8')) as ScanFile;
  if (input === undefined) {
    throw new Error('review input does not validate');
  }
  const checked = checkItems({ replies: run.replies, ...checkInputs(input, scan) });
  const found = new Set<string>();
  const lookalikes: string[] = [];
  const preexisting: string[] = [];
  const unlabelled: Scored['unlabelled'][number][] = [];
  for (const item of checked.items) {
    const verdict = classify(item, key, branch);
    if (verdict.kind === 'problem') {
      found.add(verdict.id);
    } else if (verdict.kind === 'lookalike') {
      lookalikes.push(verdict.id);
    } else if (verdict.kind === 'preexisting') {
      preexisting.push(verdict.id);
    } else {
      unlabelled.push({
        file: item.file,
        line: item.line,
        claim: item.problem,
        key: dismissKey(item.file, item.quote),
        lanes: item.lanes.join('+'),
      });
    }
  }
  return {
    run,
    checked,
    raw: run.replies.reduce((n, r) => n + r.items.length, 0),
    found,
    lookalikes,
    preexisting,
    unlabelled,
  };
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const fixed = (n: number, digits = 3): string => n.toFixed(digits);

function runNumbers(app: App, branch: string): number[] {
  const folder = path.join(cacheRoot, app.name, slug(branch));
  return existsSync(armDir(folder))
    ? readdirSync(armDir(folder))
        .map((f) => /^run-(\d+)\.json$/u.exec(f)?.[1])
        .filter((n): n is string => n !== undefined)
        .map(Number)
        // `KAWAL_BENCH_SCORE_RUNS=3` scores the first three runs only (an arm may have more).
        .filter((n) => n <= Number(process.env.KAWAL_BENCH_SCORE_RUNS ?? Infinity))
        .sort((a, b) => a - b)
    : [];
}

function report(app: App, withItems: boolean): void {
  const labels = loadLabels();
  const totals = {
    problems: 0,
    foundAtLeastOnce: 0,
    foundThrice: 0,
    foundSum: 0,
    runs: 0,
    lookalikes: 0,
    unlabelled: 0,
    real: 0,
    falseItems: 0,
    judged: 0,
    shown: 0,
    raw: 0,
    usd: 0,
    seconds: 0,
  };
  let branchesSeen = 0;
  for (const branch of app.branches) {
    const runs = runNumbers(app, branch);
    if (runs.length === 0) {
      continue;
    }
    branchesSeen += 1;
    const key = loadKey(app, branch);
    const scored = runs.map((n) => scoreRun(app, branch, n, key));
    const problems = key.vulnerabilities.filter(
      (p) => introducedIn(p, app.synthetic ? undefined : branch) && p.introducedBy !== 'base',
    );
    const meta = JSON.parse(
      readFileSync(path.join(cacheRoot, app.name, slug(branch), 'scan-meta.json'), 'utf8'),
    ) as { seconds: number };
    const counts = (p: KeyProblem): number => scored.filter((s) => s.found.has(p.id)).length;
    totals.problems += problems.length;
    totals.foundAtLeastOnce += problems.filter((p) => counts(p) > 0).length;
    totals.foundThrice += problems.filter((p) => counts(p) === scored.length).length;
    totals.foundSum += sum(scored.map((s) => s.found.size));
    totals.runs += scored.length;
    const labelOf = (key2: string): Label | undefined => labels[branch]?.[key2];
    const unlabelledAll = new Map<string, Scored['unlabelled'][number] & { runs: number }>();
    for (const s of scored) {
      totals.lookalikes += s.lookalikes.length;
      totals.shown += s.checked.items.length;
      totals.raw += s.raw;
      totals.usd += s.run.spentUsd;
      totals.seconds += s.run.seconds;
      for (const u of s.unlabelled) {
        totals.unlabelled += 1;
        const label = labelOf(u.key);
        if (label !== undefined) {
          totals.judged += 1;
          if (label.verdict === 'real') {
            totals.real += 1;
          } else {
            totals.falseItems += 1;
          }
        }
        const had = unlabelledAll.get(u.key);
        unlabelledAll.set(u.key, { ...u, runs: (had?.runs ?? 0) + 1 });
      }
    }
    if (!app.heldOut) {
      out(
        `\n## ${branch}  (${String(problems.length)} problems, ${String(scored.length)} runs, scan ${fixed(meta.seconds, 0)} s)`,
      );
      out('| problem | found | kind |\n| --- | --- | --- |');
      for (const p of problems) {
        out(`| ${p.id} | ${String(counts(p))}/${String(scored.length)} | ${p.kind ?? ''} |`);
      }
      out(
        `per run found: ${scored.map((s) => String(s.found.size)).join(', ')}; shown: ${scored.map((s) => String(s.checked.items.length)).join(', ')}; ` +
          `raw: ${scored.map((s) => String(s.raw)).join(', ')}; merged: ${scored.map((s) => String(s.raw - s.checked.dropped.length - s.checked.items.length - s.checked.omitted)).join(', ')}; ` +
          `omitted: ${scored.map((s) => String(s.checked.omitted)).join(', ')}; dropped: ${scored.map((s) => String(s.checked.dropped.length)).join(', ')}`,
      );
      out(
        `dropped reasons: ${JSON.stringify(
          scored
            .flatMap((s) => s.checked.dropped)
            .reduce<Record<string, number>>(
              (acc, d) => ({ ...acc, [d.reason]: (acc[d.reason] ?? 0) + 1 }),
              {},
            ),
        )}`,
      );
      out(
        `look-alikes reported per run: ${scored.map((s) => s.lookalikes.join('|') || '-').join(', ')}; on main's own problems: ${scored.map((s) => String(s.preexisting.length)).join(', ')}`,
      );
      out(
        `tokens in/out/thinking/cached per run: ${scored
          .map((s) => {
            const c = s.run.calls;
            return `${String(sum(c.map((x) => x.inputTokens)))}/${String(sum(c.map((x) => x.outputTokens)))}/${String(sum(c.map((x) => x.thinkingTokens)))}/${String(sum(c.map((x) => x.cachedTokens)))}`;
          })
          .join(
            ', ',
          )}; cost: ${scored.map((s) => fixed(s.run.spentUsd, 4)).join(', ')} USD; seconds: ${scored.map((s) => fixed(s.run.seconds, 0)).join(', ')}; chunks: ${String(scored[0]?.run.chunks)}`,
      );
      out(
        `calls that stopped at the limit (finish=length): ${String(sum(scored.map((s) => s.run.calls.filter((c) => c.finish === 'length').length)))}; thinking-off retries: ${String(sum(scored.map((s) => s.run.calls.filter((c) => c.thinkingOff).length)))}; runs stopped: ${
          scored
            .filter((s) => s.run.stopped !== undefined)
            .map((s) => `${String(s.run.run)}:${s.run.stopped ?? ''}`)
            .join(',') || 'none'
        }`,
      );
      const passCalls = scored.map((s) =>
        s.run.calls.filter((c) => c.lane === 'lens' || c.lane === 'rescue'),
      );
      if (scored.some((s) => s.run.gate !== undefined)) {
        out(
          `extra pass: gate ${scored[0]?.run.gate?.run === true ? 'ran' : 'skipped'} (${scored[0]?.run.gate?.signals.join('+') ?? 'no signals'}); ` +
            `pass raw items per run: ${scored.map((s) => String(s.run.replies.filter((r) => r.lane === 'lens' || r.lane === 'rescue').reduce((n, r) => n + r.items.length, 0))).join(', ')}; ` +
            `pass cost: ${passCalls.map((c) => fixed(sum(c.map((x) => x.costUsd)), 4)).join(', ')} USD; pass cached tokens: ${passCalls.map((c) => String(sum(c.map((x) => x.cachedTokens)))).join(', ')}; pass seconds: ${scored.map((s) => fixed(s.run.passSeconds ?? 0, 0)).join(', ')}`,
        );
      }
      if (withItems) {
        out(`unlabelled items (${String(unlabelledAll.size)} distinct):`);
        for (const u of unlabelledAll.values()) {
          const label = labelOf(u.key);
          out(
            `- [${label === undefined ? 'UNJUDGED' : label.verdict}] ${u.key} ${u.file}:${String(u.line)} (${u.lanes}, ${String(u.runs)} run(s)) ${u.claim}`,
          );
        }
      }
    }
  }
  out(
    `\n${app.name} total: ${String(totals.runs)} runs; found per run ${fixed(totals.foundSum / Math.max(1, totals.runs / Math.max(1, branchesSeen)), 1)} of ${String(totals.problems)} problems; ` +
      `found at least once ${String(totals.foundAtLeastOnce)} of ${String(totals.problems)}; in every run ${String(totals.foundThrice)}; ` +
      `shown ${String(totals.shown)} items (raw ${String(totals.raw)}); look-alikes ${String(totals.lookalikes)}; unlabelled ${String(totals.unlabelled)} ` +
      `(judged ${String(totals.judged)}: real ${String(totals.real)}, false ${String(totals.falseItems)}); ` +
      `cost ${fixed(totals.usd, 4)} USD; seconds ${fixed(totals.seconds, 0)}`,
  );
}

// ---- command line
async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  const [command, appName] = args;
  const app = appName === undefined ? undefined : APPS[appName];
  if (
    app === undefined ||
    (command !== 'run' && command !== 'score' && command !== 'items' && command !== 'gate')
  ) {
    process.stderr.write(
      'usage: bench-prod <run|score|items> <devset|ledger|inventory> [--runs N] [--branch B]\n',
    );
    process.exit(2);
  }
  const option = (name: string): string | undefined => {
    const at = args.indexOf(`--${name}`);
    return at < 0 ? undefined : args[at + 1];
  };
  if (command === 'gate') {
    // The depth gate (FR-AI-16) on each branch's review input with the stage's context; no model call.
    for (const branch of app.branches) {
      const file = path.join(cacheRoot, app.name, slug(branch), 'review-input-ctx.json');
      const input = existsSync(file)
        ? parseReviewInput(JSON.parse(readFileSync(file, 'utf8')))
        : undefined;
      if (input === undefined) {
        out(`${branch}: no review input with context on disk`);
        continue;
      }
      const v = depthGate(input.chunks, input.context);
      const problems = loadKey(app, branch).vulnerabilities.filter(
        (p) => introducedIn(p, app.synthetic ? undefined : branch) && p.introducedBy !== 'base',
      ).length;
      out(
        `${branch}: ${v.run ? 'RUN ' : 'SKIP'} (risk ${String(v.risk)}, removed checks ${String(v.removedChecks)}, code files ${String(v.codeFiles)}, outside callers ${String(v.outsideCallers)}; signals ${v.signals.join('+') || 'none'}); key problems ${String(problems)}${!v.run && problems > 0 ? '  <-- SKIPPED A PR WITH A KEY PROBLEM' : ''}`,
      );
    }
    return;
  }
  if (command === 'run') {
    const runs = Number(option('runs') ?? 3);
    const apiKey = readKey();
    for (const branch of app.branches.filter(
      (b) => option('branch') === undefined || b === option('branch'),
    )) {
      const folder = path.join(cacheRoot, app.name, slug(branch));
      mkdirSync(folder, { recursive: true });
      const scan = ensureScan(app, branch, folder);
      out(
        `${app.name} ${branch}: scan ${fixed(scan.seconds, 0)} s${scan.fresh ? '' : ' (cached)'}`,
      );
      if (NEEDS_STAGE_CONTEXT) {
        const seconds = ensureContextInput(app, branch, folder);
        const ctx = parseReviewInput(
          JSON.parse(readFileSync(path.join(folder, 'review-input-ctx.json'), 'utf8')),
        )?.context;
        out(
          `  context scan ${fixed(seconds, 0)} s: docs ${String(ctx?.docs.reduce((n, d) => n + d.text.length, 0) ?? 0)} chars in ${String(ctx?.docs.length ?? 0)} excerpts, code ${String(ctx?.code.reduce((n, c) => n + c.text.length, 0) ?? 0)} chars in ${String(ctx?.code.length ?? 0)} functions, ${String(ctx?.scannedFiles ?? 0)} files scanned${ctx?.skipped === undefined ? '' : `, SKIPPED: ${ctx.skipped}`}`,
        );
      }
      for (let n = 1; n <= runs; n += 1) {
        if (existsSync(path.join(armDir(folder), `run-${String(n)}.json`))) {
          continue;
        }
        if (spentSoFar() > SPEND_LIMIT_USD) {
          out(`spend limit reached (${fixed(spentSoFar(), 3)} USD); stopping`);
          return;
        }
        const result = await runOnce(app, branch, n, apiKey);
        out(
          `  run ${String(n)}: ${fixed(result.seconds, 0)} s, ${fixed(result.spentUsd, 4)} USD, ${String(result.replies.reduce((c, r) => c + r.items.length, 0))} raw items${result.stopped === undefined ? '' : `, STOPPED ${result.stopped} ${result.failure ?? ''}`}`,
        );
      }
    }
    out(`spent so far: ${fixed(spentSoFar(), 4)} USD`);
    return;
  }
  report(app, command === 'items' && !app.heldOut);
}

await main();
