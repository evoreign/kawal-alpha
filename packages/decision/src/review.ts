import type { ReviewChunk } from '@kawal/review-input';

import { admit, cacheKey, estimateCostUsd } from './budget.ts';
import type { Admission, Caps, Price, Spent } from './budget.ts';
import { parseLaneReply } from './parse.ts';
import type { RawItem } from './parse.ts';
import type { ModelFailure, ModelResult, ReviewProvider } from './provider.ts';
import { buildLanePrompt, buildPassPrompt, MAX_PASS_ITEMS } from './prompt.ts';
import type { PromptContext, ReportedItem } from './prompt.ts';
import type { CoreLane, LanePrompt, PassKind, PromptVariant } from './prompt.ts';
import type { Lane } from './prompt.ts';

/** Stored answers, by cache key. The control plane backs it with the state store (tenant-scoped). */
export interface AnswerCache {
  get(key: string): Promise<string | undefined>;
  set(key: string, text: string): Promise<void>;
}

export type CallOutcome = 'ok' | 'malformed' | 'provider_error' | 'refused_budget';

/** One call, as the decision log and the audit report record it (FR-AI-08). The prompt itself is not kept. */
export interface CallRecord {
  readonly lane: Lane;
  readonly templateSet: string;
  readonly promptHash: string;
  /** The pinned model asked for. */
  readonly model: string;
  /** What the provider says it ran; empty when no call was made. */
  readonly modelVersion: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Input tokens the provider read from its prompt cache; absent when none were (or it does not say). */
  readonly cachedTokens?: number;
  readonly costUsd: number;
  readonly cached: boolean;
  readonly retried: boolean;
  readonly outcome: CallOutcome;
  /** Elements of the reply that did not fit the form (counted, not repaired). */
  readonly rejected: number;
  /** Why a call was refused or failed, or how an answer was got when that is unusual; short and free of repository text. */
  readonly detail?: string;
}

export interface ReviewChunkOptions {
  readonly provider: ReviewProvider;
  readonly chunk: ReviewChunk;
  readonly lanes: readonly CoreLane[];
  /** The template set; `v1` (the default) is the original, `v2` puts the shared data first and is cached. */
  readonly template?: 'v1' | 'v2' | PromptVariant;
  /** Context blocks for the data-first template (FR-AI-15); never in `v1`. */
  readonly context?: PromptContext;
  /** The pinned model id. */
  readonly model: string;
  readonly price: Price;
  readonly maxReplyTokens: number;
  /** The thinking budget per call, on top of `maxReplyTokens` (see `ModelRequest`). */
  readonly reasoningTokens?: number;
  readonly caps: Caps;
  /** What is already spent on this pull request and this month, before this chunk. */
  readonly spent: Spent;
  readonly cache?: AnswerCache;
  /**
   * Waits before a retry. The caller supplies a real timer (this package has no clock); without one
   * a retry follows at once, which is what the tests want.
   */
  readonly sleep?: (ms: number) => Promise<void>;
  /** The caller's clock (milliseconds), to time the warm-up lane and the others; unset: untimed. */
  readonly now?: () => number;
}

/** What went wrong in a call the provider did not answer. */
export interface CallFailure {
  readonly kind: ModelFailure;
  readonly status?: number;
  readonly message: string;
}

export interface ChunkReview {
  /** The items of each lane that produced a readable reply. */
  readonly replies: readonly { readonly lane: Lane; readonly items: readonly RawItem[] }[];
  readonly records: readonly CallRecord[];
  /** What this chunk spent, to add to the running totals. */
  readonly spentUsd: number;
  /** Set when a lane could not run for a reason the status line must show. */
  readonly stopped?: 'pull_request_budget' | 'month_budget' | 'provider_error';
  /** The failure that ended a lane, when `stopped` is `provider_error`: what to tell the reader. */
  readonly failure?: CallFailure;
  /** With `now`: how long the warm-up lane, then the other lanes, took (NFR-09). */
  readonly millis?: { readonly warm: number; readonly lanes: number };
}

/** A failure that passes by itself: waiting a little and asking again is worth one more call. */
const RETRIES = 2;
const retryable = (failure: CallFailure): boolean =>
  failure.kind === 'rate_limited' ||
  failure.kind === 'timeout' ||
  failure.kind === 'unreachable' ||
  (failure.kind === 'provider_error' && (failure.status ?? 0) >= 500);

/** How long to wait before retry number `attempt` (1-based): as long as the provider asks, within bounds. */
function waitMs(failure: CallFailure & { retryAfterSeconds?: number }, attempt: number): number {
  if (failure.kind === 'rate_limited') {
    return Math.min(30, failure.retryAfterSeconds ?? 5 * attempt) * 1000;
  }
  return 2000 * attempt;
}

/** A shared prefix shorter than this (about 512 tokens, the least Claude Haiku 5.5 caches) is not worth a warm-up call. */
const CACHE_MIN_CHARS = 2500;

const RETRY_NOTE =
  'Your previous reply could not be used. Answer again with ONLY the JSON array described above.';

/**
 * Reviews one chunk, one model call per lane (the lanes run side by side), never throwing
 * (FR-AI-03). Before each call the budget is checked on an upper estimate (FR-AI-06); an identical
 * prompt asked of the same pinned model is answered from the cache at no cost; an unusable reply is
 * asked again once with the reason, then recorded as malformed (FR-AI-07). Every call, refused or
 * made, leaves a record (FR-AI-08).
 */
export async function reviewChunk(options: ReviewChunkOptions): Promise<ChunkReview> {
  const prompts = options.lanes.map((lane) =>
    buildLanePrompt(lane, options.chunk, options.template, options.context),
  );
  // One lane warms the provider's cache for the others when the shared prefix is long enough.
  const warm = prompts.length > 1 && (prompts[0]?.sharedPrefix?.length ?? 0) >= CACHE_MIN_CHARS;
  return askAll(options, prompts, warm);
}

export interface ReviewPassOptions extends Omit<ReviewChunkOptions, 'lanes' | 'template'> {
  readonly pass: PassKind;
  /** A data-first template: the pass reuses the core lanes' shared prefix. */
  readonly template?: 'v2' | PromptVariant;
  /** What the core lanes reported on this chunk; only the rescue pass is shown it. */
  readonly reported?: readonly ReportedItem[];
}

/**
 * The one extra pass on one chunk (FR-AI-16), asked after the core lanes of every chunk. Its prompt
 * starts with the same shared prefix, so the provider may answer most of it from its cache; the fuse
 * still plans it at full input price, since nothing verifies the cache is hit. At most
 * `MAX_PASS_ITEMS` of its items are kept; they go through `checkItems` like any lane's.
 */
export async function reviewPass(options: ReviewPassOptions): Promise<ChunkReview> {
  const prompt = buildPassPrompt(
    options.pass,
    options.chunk,
    options.template,
    options.context,
    options.pass === 'rescue' ? (options.reported ?? []) : [],
  );
  const review = await askAll(options, [prompt], false);
  return {
    ...review,
    replies: review.replies.map((r) => ({ ...r, items: r.items.slice(0, MAX_PASS_ITEMS) })),
  };
}

/** Asks the given prompts of one chunk under the fuses; `warm` runs the first one alone first. */
async function askAll(
  options: Omit<ReviewChunkOptions, 'lanes' | 'template'>,
  prompts: readonly LanePrompt[],
  warm: boolean,
): Promise<ChunkReview> {
  const { model, price, maxReplyTokens, caps } = options;

  // A1: the cache is read first. An answer already stored costs nothing, so it is never charged
  // against a fuse, and a rescan whose answers are all cached works even at the cap. A stored answer
  // that no longer reads (the form changed) is a miss.
  const hits = await Promise.all(
    prompts.map(async (prompt) => {
      const stored = await options.cache?.get(cacheKey(prompt.hash, model, prompt.templateSet));
      return stored !== undefined && parseLaneReply(stored).ok ? stored : undefined;
    }),
  );

  // Plan the spend of the lanes that miss together, so two lanes cannot both pass a cap that only one fits.
  let planned = 0;
  // Admission plans at full input price: nothing verifies that a later lane hits the cache (the marker
  // may be ignored, the first lane may be answered from the stored cache or refused), so the saving is
  // never assumed. The warming lane is planned at the write price (a quarter more on the shared prefix).
  // What is charged afterwards is the provider's reported cost, which does include the savings.
  const estimates = prompts.map((prompt, index) => {
    const shared = warm ? (prompt.sharedPrefix?.length ?? 0) : 0;
    const weight = index === 0 ? 1.25 : 1;
    // Thinking is billed as output, so the fuse plans for it too.
    return estimateCostUsd(
      prompt.text.length - shared + shared * weight,
      maxReplyTokens + (options.reasoningTokens ?? 0),
      price,
    );
  });
  const admitted = prompts.map((prompt, index): Admission => {
    if (hits[index] !== undefined) {
      return { ok: true };
    }
    const estimate = estimates[index] ?? 0;
    const verdict = admit(
      {
        pullRequestUsd: options.spent.pullRequestUsd + planned,
        monthUsd: options.spent.monthUsd + planned,
      },
      caps,
      estimate,
    );
    if (verdict.ok) {
      planned += estimate;
    }
    return verdict;
  });

  const runLane = async (prompt: (typeof prompts)[number], index: number) => {
    const verdict = admitted[index];
    const base = {
      lane: prompt.lane,
      templateSet: prompt.templateSet,
      promptHash: prompt.hash,
      model,
    };
    if (verdict?.ok !== true) {
      const reason = verdict?.ok === false ? verdict.reason : 'pull_request_budget';
      const record: CallRecord = {
        ...base,
        modelVersion: '',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        cached: false,
        retried: false,
        outcome: 'refused_budget',
        rejected: 0,
        detail: reason,
      };
      return { record, items: undefined, stop: reason };
    }
    // Asking again (a retry, a cut-off reply, an unreadable reply) is another paid call, so it
    // needs room under the caps on top of everything planned, and an ask that fits reserves its
    // estimate in the plan at once: several asks on one lane, and asks of lanes running side by
    // side, add up instead of each passing on its own.
    const mayAskAgain = (): boolean => {
      const estimate = estimates[index] ?? 0;
      const verdict = admit(
        {
          pullRequestUsd: options.spent.pullRequestUsd + planned,
          monthUsd: options.spent.monthUsd + planned,
        },
        caps,
        estimate,
      );
      if (verdict.ok) {
        planned += estimate;
      }
      return verdict.ok;
    };
    return askLane({
      ...options,
      prompt: prompt.text,
      base,
      promptHash: prompt.hash,
      ...(prompt.sharedPrefix === undefined ? {} : { sharedPrefix: prompt.sharedPrefix }),
      cachedText: hits[index],
      mayAskAgain,
    });
  };
  // One lane first, so the others read the cache it wrote; without a cacheable prefix all run at once.
  const head = prompts[0];
  const started = options.now?.();
  const first = warm && head !== undefined ? await runLane(head, 0) : undefined;
  const warmed = first === undefined ? started : options.now?.();
  const results = await Promise.all(
    prompts.map((prompt, index) =>
      first !== undefined && index === 0 ? Promise.resolve(first) : runLane(prompt, index),
    ),
  );
  const ended = options.now?.();

  const stops = results.flatMap((r) => (r.stop === undefined ? [] : [r.stop]));
  const failure = results.find((r) => r.failure !== undefined)?.failure;
  return {
    replies: results.flatMap((r, i) =>
      r.items === undefined ? [] : [{ lane: prompts[i]?.lane ?? 'combined', items: r.items }],
    ),
    records: results.map((r) => r.record),
    spentUsd: results.reduce((n, r) => n + r.record.costUsd, 0),
    ...(stops[0] === undefined ? {} : { stopped: stops[0] }),
    ...(failure === undefined ? {} : { failure }),
    ...(started === undefined || warmed === undefined || ended === undefined
      ? {}
      : { millis: { warm: warmed - started, lanes: ended - warmed } }),
  };
}

interface LaneRun {
  readonly record: CallRecord;
  readonly items: readonly RawItem[] | undefined;
  readonly stop: 'pull_request_budget' | 'month_budget' | 'provider_error' | undefined;
  readonly failure?: CallFailure;
}

async function askLane(
  options: Omit<ReviewChunkOptions, 'lanes' | 'template'> & {
    readonly prompt: string;
    readonly promptHash: string;
    readonly sharedPrefix?: string;
    /** A stored, readable answer to this prompt, when there is one. */
    readonly cachedText: string | undefined;
    /** Whether one more paid call still fits under the caps; when it does, its cost is reserved. */
    readonly mayAskAgain: () => boolean;
    readonly base: Pick<CallRecord, 'lane' | 'templateSet' | 'promptHash' | 'model'>;
  },
): Promise<LaneRun> {
  const { provider, model, maxReplyTokens, cache, base } = options;
  const key = cacheKey(options.promptHash, model, base.templateSet);
  let cached = false;
  let text: string | undefined = options.cachedText;
  let modelVersion = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let costUsd = 0;
  let retried = false;

  const fail = (failure: CallFailure): LaneRun => ({
    record: {
      ...base,
      modelVersion,
      inputTokens,
      outputTokens,
      ...(cachedTokens > 0 ? { cachedTokens } : {}),
      costUsd,
      cached: false,
      retried,
      outcome: 'provider_error',
      rejected: 0,
      // Kind, status and the provider's own short words: enough to tell a limit from an outage.
      detail:
        `${failure.kind}${failure.status === undefined ? '' : ` ${String(failure.status)}`}: ${failure.message}`.slice(
          0,
          300,
        ),
    },
    items: undefined,
    stop: 'provider_error',
    failure,
  });

  // B14: what a call is charged, by the provider's cost or else by its tokens, never as free.
  const charge = (usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedTokens?: number;
    readonly costUsd?: number;
  }): void => {
    inputTokens += usage.inputTokens;
    cachedTokens += usage.cachedTokens ?? 0;
    outputTokens += usage.outputTokens;
    costUsd +=
      usage.costUsd ??
      usage.inputTokens * options.price.inputPerToken +
        usage.outputTokens * options.price.outputPerToken;
  };
  // A reply that failed but was billed (a cut-off reply) is charged too, so the fuses see it.
  const ask = async (prompt: string, reasoning: number | undefined): Promise<ModelResult> => {
    const result = await provider.complete({
      model,
      prompt,
      maxReplyTokens,
      ...(options.sharedPrefix === undefined ? {} : { sharedPrefix: options.sharedPrefix }),
      ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
    });
    if (!result.ok && result.usage !== undefined) {
      charge(result.usage);
    }
    return result;
  };
  // Set inside `call`; an object, so the compiler does not take it as always false afterwards.
  const answered = { thinkingOff: false };

  const call = async (prompt: string): Promise<string | LaneRun> => {
    let result = await ask(prompt, options.reasoningTokens);
    // A call that timed out or failed on the provider's side may still have been billed, so a retry
    // needs room under the caps like any other paid call.
    for (
      let attempt = 1;
      !result.ok && retryable(result) && attempt <= RETRIES && options.mayAskAgain();
      attempt += 1
    ) {
      retried = true;
      await (options.sleep ?? (() => Promise.resolve()))(waitMs(result, attempt));
      result = await ask(prompt, options.reasoningTokens);
    }
    // Thinking used all its room and left no answer (a large chunk): ask once more with thinking
    // off, so the whole reply room goes to the answer. A second paid call, so it needs room too.
    if (
      !result.ok &&
      result.cutOff === true &&
      options.reasoningTokens !== 0 &&
      options.mayAskAgain()
    ) {
      retried = true;
      answered.thinkingOff = true;
      result = await ask(prompt, 0);
    }
    if (!result.ok) {
      return fail({
        kind: result.kind,
        message: result.message,
        ...(result.status === undefined ? {} : { status: result.status }),
      });
    }
    modelVersion = result.reply.modelVersion;
    charge(result.reply);
    return result.reply.text;
  };

  if (text === undefined) {
    const first = await call(options.prompt);
    if (typeof first !== 'string') {
      return first;
    }
    text = first;
  } else {
    cached = true;
  }

  let parsed = parseLaneReply(text);
  let notAskedAgain = false;
  if (!parsed.ok && !cached && !options.mayAskAgain()) {
    notAskedAgain = true;
  } else if (!parsed.ok && !cached) {
    retried = true;
    const second = await call(`${options.prompt}\n\n${RETRY_NOTE} (${parsed.error})`);
    if (typeof second !== 'string') {
      return second;
    }
    text = second;
    parsed = parseLaneReply(second);
  }
  if (parsed.ok) {
    if (!cached) {
      await cache?.set(key, text);
    }
    return {
      record: {
        ...base,
        modelVersion,
        inputTokens,
        outputTokens,
        ...(cachedTokens > 0 ? { cachedTokens } : {}),
        costUsd,
        cached,
        retried,
        outcome: 'ok',
        rejected: parsed.rejected,
        ...(answered.thinkingOff
          ? { detail: 'thinking used all its room; answered with thinking off' }
          : {}),
      },
      items: parsed.items,
      stop: undefined,
    };
  }
  return {
    record: {
      ...base,
      modelVersion,
      inputTokens,
      outputTokens,
      ...(cachedTokens > 0 ? { cachedTokens } : {}),
      costUsd,
      cached,
      retried,
      outcome: 'malformed',
      rejected: 0,
      detail: notAskedAgain
        ? `${parsed.error} Not asked again: it would exceed the spending limit.`
        : parsed.error,
    },
    items: undefined,
    stop: undefined,
  };
}
