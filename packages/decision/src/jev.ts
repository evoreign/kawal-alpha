import { ruleAnswers, validRequest } from './decide.ts';
import type {
  DecisionAnswer,
  DecisionAsk,
  DecisionFallback,
  DecisionProvider,
  DecisionRequest,
  DecisionResult,
  RuleTable,
} from './decide.ts';
import type { Transport } from './openrouter.ts';
import type { ModelFailure } from './provider.ts';

/**
 * Everything specific to OpenRouter's alpha decisions endpoint lives in this file: the path, the
 * question and answer shapes, the dated model name, and its price. Verified on 2026-12-01
 * (docs/notes/2026-12-01-jev-decisions.md). When the alpha API changes, only this file changes.
 */

/** The pinned, dated model (FR-DEC-10). A reply naming another model is a failure. */
export const JEV_MODEL = 'typesafe/jev-1.14-20261014';

/** USD per input token; output is not billed (OpenRouter model list, 2026-12-01). */
export const JEV_INPUT_USD_PER_TOKEN = 0.042 / 1_000_000;

/** The transport path, relative to the decisions base URL (`https://openrouter.ai/api/alpha`). */
export const JEV_PATH = '/decisions';

export interface JevOptions {
  /** From the control plane: it holds the key, the base URL and the timeout (about 3 s). */
  readonly transport: Transport;
  readonly model: typeof JEV_MODEL;
  /** Answers whenever Jev cannot: always the rule table. */
  readonly fallback: RuleTable;
  /** A call whose estimated cost is above this is not sent. */
  readonly maxCostUsdPerPr: number;
  /** A clock for `latencyMs`, injected so this package reads none of its own. */
  readonly now?: () => number;
}

/** Characters per token for the pre-flight cost estimate: low on purpose, so the estimate is high. */
const CHARS_PER_TOKEN = 3;

function questionOf(ask: DecisionAsk): Record<string, unknown> {
  switch (ask.kind) {
    case 'noul':
      return {
        type: 'noul',
        instructions: ask.instructions,
        ...(ask.criteria === undefined ? {} : { criteria: ask.criteria }),
      };
    case 'choice':
      return { type: 'choice', instructions: ask.instructions, criteria: ask.options };
    case 'score':
      return { type: 'score', instructions: ask.instructions, criteria: ask.scale };
  }
}

const isProbability = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

function probabilities(value: unknown): Record<string, number> | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.every(([, v]) => isProbability(v))
    ? Object.fromEntries(entries as [string, number][])
    : undefined;
}

/** One answer read against its ask; undefined when it does not fit the ask. */
function answerOf(ask: DecisionAsk, raw: unknown): DecisionAnswer | undefined {
  const data = raw as Record<string, unknown> | null | undefined;
  if (data?.type === 'refusal') {
    return { kind: 'refused' };
  }
  const confidence = isProbability(data?.confidence) ? { confidence: data.confidence } : {};
  switch (ask.kind) {
    case 'noul':
      return data?.type === 'noul' && isProbability(data.noul)
        ? { kind: 'noul', p: data.noul }
        : undefined;
    case 'choice': {
      const probs = probabilities(data?.probabilities) ?? {};
      return data?.type === 'choice' &&
        typeof data.choice === 'string' &&
        Object.hasOwn(ask.options, data.choice)
        ? { kind: 'choice', choice: data.choice, probabilities: probs, ...confidence }
        : undefined;
    }
    case 'score': {
      const probs = probabilities(data?.probabilities) ?? {};
      return data?.type === 'score' &&
        typeof data.score === 'number' &&
        Number.isFinite(data.score) &&
        data.score >= 0 &&
        data.score <= ask.scale.length - 1
        ? { kind: 'score', score: data.score, probabilities: probs, ...confidence }
        : undefined;
    }
  }
}

function failureFor(status: number): ModelFailure {
  if (status === 429) {
    return 'rate_limited';
  }
  if (status === 402) {
    return 'out_of_credits';
  }
  return status === 401 || status === 403 ? 'unauthorized' : 'provider_error';
}

/**
 * Jev through `POST /api/alpha/decisions` (FR-DEC-07). All asks go in one call. Any failure (a bad
 * status, a reply that is not JSON, a reply from another model, an answer that does not fit its
 * ask, a call estimated over the per-PR limit) gives the rule table's answers with `fellBack` set.
 * It never throws.
 */
export function createJevProvider(options: JevOptions): DecisionProvider {
  const now = options.now ?? (() => 0);
  return {
    name: 'jev',
    async decide(request: DecisionRequest): Promise<DecisionResult> {
      const started = now();
      const fallBack = (why: DecisionFallback, costUsd = 0): DecisionResult => ({
        provider: 'rule',
        modelVersion: options.model,
        answers: ruleAnswers(options.fallback, request),
        costUsd,
        latencyMs: Math.max(0, now() - started),
        fellBack: why,
      });
      if (!validRequest(request)) {
        return fallBack('invalid_request');
      }
      const body = JSON.stringify({
        model: options.model,
        state: request.state,
        questions: Object.fromEntries(request.asks.map((a) => [a.id, questionOf(a)])),
      });
      if ((body.length / CHARS_PER_TOKEN) * JEV_INPUT_USD_PER_TOKEN > options.maxCostUsdPerPr) {
        return fallBack('over_budget');
      }
      let response: Awaited<ReturnType<Transport>>;
      try {
        response = await options.transport({ path: JEV_PATH, body });
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        return fallBack(
          name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable',
        );
      }
      if (response.status < 200 || response.status >= 300) {
        return fallBack(failureFor(response.status));
      }
      let data: {
        model?: unknown;
        answers?: Record<string, unknown>;
        usage?: { cost?: unknown };
        error?: { code?: unknown };
      };
      try {
        data = JSON.parse(response.body) as typeof data;
      } catch {
        return fallBack('malformed');
      }
      const cost =
        typeof data.usage?.cost === 'number' && Number.isFinite(data.usage.cost)
          ? data.usage.cost
          : 0;
      if (data.error !== undefined) {
        return fallBack(
          typeof data.error.code === 'number' ? failureFor(data.error.code) : 'provider_error',
          cost,
        );
      }
      if (data.model !== options.model) {
        // A retired or swapped version is noticed here, not in the answers.
        return fallBack('model_mismatch', cost);
      }
      const answers: Record<string, DecisionAnswer> = {};
      for (const ask of request.asks) {
        const answer = answerOf(ask, data.answers?.[ask.id]);
        if (answer === undefined) {
          return fallBack('malformed', cost);
        }
        answers[ask.id] = answer;
      }
      return {
        provider: 'jev',
        modelVersion: options.model,
        answers,
        costUsd: cost,
        latencyMs: Math.max(0, now() - started),
      };
    },
  };
}
