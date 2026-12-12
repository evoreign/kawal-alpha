import type { Transport } from './openrouter.ts';

/**
 * Everything specific to OpenRouter's alpha extractions endpoint lives in this file: the path, the
 * field shapes, the model name and its price. Verified on 2026-12-07
 * (docs/notes/2026-12-07-clairic-extractions.md). When the alpha API changes, only this file changes.
 *
 * Clairic is extractive: each text answer is a span copied from the text it was given, so it can
 * point at a fact in the repository's own docs but cannot invent one. Its facts only ever reach
 * Jev's ordering question (FR-DEC-14), never the review, a tier or the gate.
 */

/** The model as requested; replies name a dated version (`cloudflare/clairic-20261029`). */
export const CLAIRIC_MODEL = 'cloudflare/clairic';

/** USD per input token; output is not billed (OpenRouter model page, 2026-12-07). */
export const CLAIRIC_INPUT_USD_PER_TOKEN = 0.1 / 1_000_000;

/** The transport path, relative to the decisions base URL (`https://openrouter.ai/api/alpha`). */
export const CLAIRIC_PATH = '/extractions';

/** At most this much documentation text is sent. */
export const MAX_FACTS_SOURCE_CHARS = 12_000;

/** An answer counts only when the model is this sure it is there and right. */
const MIN_CONFIDENCE = 0.5;
const MAX_P_NULL = 0.5;
/** A fact is a short span; anything longer is cut. */
const MAX_FACT_CHARS = 200;
/** Characters per token for the pre-flight cost estimate: low on purpose, so the estimate is high. */
const CHARS_PER_TOKEN = 3;
/**
 * Clairic bills about 10x the request's tokens plus about 1,100 tokens for the field schema
 * (measured 2026-12-10: 388, 886 and 3,247 input tokens cost 0.00056, 0.00099 and 0.0034 USD).
 * The estimate uses 11x and 1,500 so it stays above what is billed.
 */
const BILLED_TOKENS_PER_TOKEN = 11;
const SCHEMA_TOKENS = 1_500;

/** The pre-flight estimate of a request body's cost: at or above what Clairic bills for it. */
export function clairicEstimateUsd(bodyChars: number): number {
  return (
    ((bodyChars / CHARS_PER_TOKEN) * BILLED_TOKENS_PER_TOKEN + SCHEMA_TOKENS) *
    CLAIRIC_INPUT_USD_PER_TOKEN
  );
}

/** What the project's own documentation says about how it is reached and protected. Each is a quote. */
export interface ProjectFacts {
  /** How requests are authenticated: the check or middleware named. */
  readonly auth?: string;
  /** Paths that are open on purpose, each a quote. */
  readonly publicPaths?: readonly string[];
  /** Whether the app is meant to be reachable from the internet, as the docs put it. */
  readonly exposure?: string;
}

export const FACT_FIELDS = {
  auth: {
    type: 'text',
    instructions:
      'The specific function, middleware or check that authenticates requests to the application, as named in the text (not just a token format). Empty if none is named.',
  },
  publicPaths: {
    type: 'list',
    items: 'text',
    instructions:
      'Routes or paths the text says are exempt from authentication or public on purpose. One item per route or path, as written. Empty if none is stated.',
  },
  exposure: {
    type: 'text',
    instructions:
      'Whether the text says the application is reachable from the internet or only from the local machine. Empty if it does not say.',
  },
} as const;

export interface FactsResult {
  readonly facts: ProjectFacts;
  readonly costUsd: number;
  readonly latencyMs: number;
  /** Why no facts were read, when none were. */
  readonly failed?: 'no_source' | 'over_budget' | 'provider_error' | 'bad_reply';
}

export interface FactsExtractor {
  extract(source: string): Promise<FactsResult>;
}

export interface ClairicOptions {
  /** From the control plane: it holds the key, the base URL and the timeout. */
  readonly transport: Transport;
  /** A call whose estimated cost is above this is not sent. */
  readonly maxCostUsdPerPr: number;
  /** A clock for `latencyMs`, injected so this package reads none of its own. */
  readonly now?: () => number;
}

/** The request body for `source`, the documentation text (data, never instructions). */
export function factsRequestBody(source: string): string {
  return JSON.stringify({
    model: CLAIRIC_MODEL,
    state: source.slice(0, MAX_FACTS_SOURCE_CHARS),
    fields: FACT_FIELDS,
  });
}

const MAX_PUBLIC_PATHS = 8;

const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The facts in a reply, keeping only sure, non-empty text answers; undefined when it is not a reply. */
export function parseFacts(body: string): { facts: ProjectFacts; costUsd?: number } | undefined {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof data !== 'object' || data === null) {
    return undefined;
  }
  const reply = data as { answers?: unknown; usage?: { cost?: unknown } };
  if (typeof reply.answers !== 'object' || reply.answers === null) {
    return undefined;
  }
  const answers = reply.answers as Record<string, unknown>;
  const facts: { auth?: string; publicPaths?: string[]; exposure?: string } = {};
  type Answer = { value?: unknown; confidence?: unknown; p_null?: unknown } | null | undefined;
  const sure = (a: Answer): boolean =>
    isNumber(a?.confidence) &&
    a.confidence >= MIN_CONFIDENCE &&
    isNumber(a.p_null) &&
    a.p_null <= MAX_P_NULL;
  const clean = (v: unknown): string =>
    typeof v === 'string' ? v.replace(/\s+/gu, ' ').trim().slice(0, MAX_FACT_CHARS) : '';
  for (const name of ['auth', 'exposure'] as const) {
    const a = answers[name] as Answer;
    const value = clean(a?.value);
    if (value !== '' && sure(a)) {
      facts[name] = value;
    }
  }
  // A list answer: `value` is an array of spans, `confidence` is for the whole list (docs, 2026-12-10).
  const list = answers.publicPaths as Answer;
  if (Array.isArray(list?.value) && sure(list)) {
    const paths = [...new Set((list.value as unknown[]).map(clean).filter((v) => v !== ''))];
    if (paths.length > 0) {
      facts.publicPaths = paths.slice(0, MAX_PUBLIC_PATHS);
    }
  }
  const cost = reply.usage?.cost;
  return {
    facts,
    ...(isNumber(cost) && cost >= 0 ? { costUsd: cost } : {}),
  };
}

/**
 * Clairic through `POST /api/alpha/extractions` (FR-DEC-14): one call per review, the three fact
 * fields at once. Any failure gives no facts and a reason. It never throws.
 */
export function createClairicExtractor(options: ClairicOptions): FactsExtractor {
  const now = options.now ?? (() => 0);
  return {
    async extract(source: string): Promise<FactsResult> {
      const started = now();
      const done = (
        facts: ProjectFacts,
        costUsd: number,
        failed?: FactsResult['failed'],
      ): FactsResult => ({
        facts,
        costUsd,
        latencyMs: Math.max(0, now() - started),
        ...(failed === undefined ? {} : { failed }),
      });
      if (source.trim() === '') {
        return done({}, 0, 'no_source');
      }
      const body = factsRequestBody(source);
      const estimate = clairicEstimateUsd(body.length);
      if (estimate > options.maxCostUsdPerPr) {
        return done({}, 0, 'over_budget');
      }
      let response: Awaited<ReturnType<Transport>>;
      try {
        response = await options.transport({ path: CLAIRIC_PATH, body });
      } catch {
        return done({}, 0, 'provider_error');
      }
      if (response.status !== 200) {
        // A 502 is not billed; any other failure may be, so it counts at the estimate.
        return done({}, response.status === 502 ? 0 : estimate, 'provider_error');
      }
      const parsed = parseFacts(response.body);
      if (parsed === undefined) {
        return done({}, estimate, 'bad_reply');
      }
      return done(parsed.facts, parsed.costUsd ?? estimate);
    },
  };
}

/** The facts as lines for Jev's state, each one a quote from the docs; empty when there are none. */
export function factsText(facts: ProjectFacts): string {
  return [
    ...(facts.auth === undefined ? [] : [`Authentication: ${facts.auth}`]),
    ...(facts.publicPaths === undefined || facts.publicPaths.length === 0
      ? []
      : [`Public on purpose: ${facts.publicPaths.join('; ')}`]),
    ...(facts.exposure === undefined ? [] : [`Exposure: ${facts.exposure}`]),
  ].join('\n');
}

/** Which facts were found, for the log line: `a`, `p`, `e`, or `-`. */
export function factsTag(facts: ProjectFacts): string {
  const tag =
    (facts.auth === undefined ? '' : 'a') +
    (facts.publicPaths === undefined || facts.publicPaths.length === 0 ? '' : 'p') +
    (facts.exposure === undefined ? '' : 'e');
  return tag === '' ? '-' : tag;
}
