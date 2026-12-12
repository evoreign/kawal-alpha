import {
  buildOrderRequest,
  buildShadowRequest,
  codeLinesChanged,
  createRuleProvider,
  decisionCacheKey,
  factsTag,
  MAX_FACTS_SOURCE_CHARS,
  depthGate,
  JEV_MODEL,
  RULE_VERSION,
  shadowLine,
  shadowOrder,
  shadowRules,
  sizeGate,
} from '@kawal/decision';
import type {
  DecisionProvider,
  DecisionRequest,
  DecisionResult,
  FactsExtractor,
  FactsResult,
  OrderItem,
  PullDescription,
} from '@kawal/decision';
import type { ReviewInput } from '@kawal/review-input';
import type { PullRef, ServiceState } from '@kawal/state';

/** The cache prefix that keeps decision answers apart from review replies in `ai_cache`. */
const CACHE_PREFIX = 'decision:';

export interface ShadowDeps {
  readonly state: ServiceState;
  /** The Jev provider, or undefined when decisions are off. */
  readonly decisions?: DecisionProvider;
  readonly mode: 'off' | 'shadow' | 'order';
  /** Clairic, when `KAWAL_DECISIONS_FACTS=on` (FR-DEC-14): docs facts for a second ordering. */
  readonly facts?: FactsExtractor;
  readonly log: (line: string) => void;
}

export interface ShadowRequest {
  readonly installationId: number;
  readonly repo: { readonly owner: string; readonly name: string };
  readonly ref: PullRef;
  readonly headSha: string;
  readonly input: ReviewInput;
  /** Reads the pull request's title and body (untrusted); called only in shadow mode. */
  readonly describe?: () => Promise<PullDescription | undefined>;
  /** The items the review shows, in the order shown. */
  readonly items: readonly OrderItem[];
  /** The month a spend belongs to (`YYYY-MM`). */
  readonly month: string;
}

/**
 * FR-DEC-13 and FR-DEC-11, after the review has decided what to show: records the pull request's
 * size for its repository's p75, and in shadow mode asks Jev the depth and description questions
 * in one call (and, with two or more items, "likely real" per item in a second) and logs one line
 * comparing its answers with the rule gate's and the size gate's. It returns nothing, so it cannot
 * change the review; a failure is logged and swallowed.
 */
export async function runDecisionShadow(
  deps: ShadowDeps,
  request: ShadowRequest,
): Promise<readonly number[] | undefined> {
  const { state, log } = deps;
  const { ref, input, installationId } = request;
  const label = `${request.repo.owner}/${request.repo.name}#${String(ref.pullNumber)} at ${request.headSha.slice(0, 12)}`;
  try {
    const lines = codeLinesChanged(input.chunks);
    const depth = depthGate(input.chunks, input.context);
    const size = sizeGate(lines, state.prSizes(installationId, ref), depth);
    state.recordPrSize(installationId, ref, lines);
    if (deps.mode === 'off' || deps.decisions === undefined) {
      return undefined;
    }
    const provider = deps.decisions;
    const description = await request.describe?.().catch(() => undefined);
    const ask = async (req: DecisionRequest): Promise<DecisionResult> => {
      const key = `${CACHE_PREFIX}${decisionCacheKey(req, provider.name === 'jev' ? JEV_MODEL : RULE_VERSION)}`;
      const cached = state.aiCacheGet(ref.repositoryId, key);
      if (cached !== undefined) {
        // FR-DEC-08: a replay is the cached decision, at no cost.
        return { ...(JSON.parse(cached) as DecisionResult), costUsd: 0, latencyMs: 0 };
      }
      const result = await provider.decide(req);
      if (result.provider === 'jev') {
        state.aiCacheSet(ref.repositoryId, key, JSON.stringify(result));
      }
      state.addAiSpend(installationId, ref, request.month, result.costUsd);
      return result;
    };
    const shadowReq = buildShadowRequest({
      chunks: input.chunks,
      depth,
      size,
      ...(description === undefined ? {} : { description }),
    });
    const jev = await ask(shadowReq);
    const rule = await createRuleProvider(shadowRules(depth, description)).decide(shadowReq);
    let order: { jev: number[]; rule: number[] } | undefined;
    let orderResult: DecisionResult | undefined;
    let withFacts: Parameters<typeof shadowLine>[0]['withFacts'];
    if (request.items.length >= 2) {
      const orderReq = buildOrderRequest(request.items);
      orderResult = await ask(orderReq);
      const count = orderReq.asks.length;
      order = { jev: shadowOrder(count, orderResult), rule: shadowOrder(count, undefined) };
      if (deps.facts !== undefined) {
        const read: FactsResult = await deps.facts.extract(factsSource(input));
        state.addAiSpend(installationId, ref, request.month, read.costUsd);
        const tag = factsTag(read.facts);
        const factsReq = tag === '-' ? undefined : buildOrderRequest(request.items, read.facts);
        const result = factsReq === undefined ? undefined : await ask(factsReq);
        withFacts = {
          order: result === undefined ? order.jev : shadowOrder(count, result),
          tag,
          ...(result === undefined ? {} : { result }),
          factsCostUsd: read.costUsd,
          factsLatencyMs: read.latencyMs,
          ...(read.failed === undefined ? {} : { failed: read.failed }),
        };
      }
    }
    // FR-DEC-15: the order to show. Jev with the docs' facts when it answered, else Jev alone; a
    // fallback to the rules gives no order, so the items keep the review's own.
    const applied =
      order === undefined
        ? undefined
        : withFacts?.result?.provider === 'jev'
          ? { order: withFacts.order, from: 'jevf' }
          : orderResult?.provider === 'jev'
            ? { order: order.jev, from: 'jev' }
            : undefined;
    log(
      `decisions: ${label}: ${shadowLine({
        jev,
        rule,
        size,
        pass: depth.run,
        ...(order === undefined ? {} : { order }),
        ...(orderResult === undefined ? {} : { orderResult }),
        ...(withFacts === undefined ? {} : { withFacts }),
      })}${deps.mode === 'order' ? ` applied=${applied === undefined ? 'none' : applied.from}` : ''}`,
    );
    return deps.mode === 'order' ? applied?.order : undefined;
  } catch (error) {
    log(
      `decisions: ${label}: shadow failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** Words that make a paragraph or an excerpt about who may reach what. */
const ACCESS_WORDS =
  /auth|log ?in|sign[- ]?in|token|session|credential|public|anonymous|permission|access|allow|guard|middleware|role|admin|internet|localhost|exposed/iu;

/**
 * The text Clairic reads (FR-DEC-14): the review context's docs paragraphs and its unchanged code
 * (callers first), minus any file this pull request changes, so the author cannot write the facts
 * that order their own items. The rest equals the base branch. Pieces that talk about access come
 * first, so the cap cuts the others. The code is there because a rule such as "every route needs a
 * login" is often written only where the routes are wired, not in the docs.
 */
export function factsSource(input: ReviewInput): string {
  const changed = new Set(input.chunks.flatMap((c) => c.files.map((f) => f.path)));
  const pieces = [
    ...(input.context?.docs ?? []).map((d) => ({ file: d.file, text: d.text })),
    ...(input.context?.code ?? []).map((c) => ({ file: c.file, text: c.text })),
  ]
    .filter((d) => !changed.has(d.file))
    .map((d) => ({ text: `${d.file}:\n${d.text}`, access: ACCESS_WORDS.test(d.text) }));
  return [...pieces.filter((p) => p.access), ...pieces.filter((p) => !p.access)]
    .map((p) => p.text)
    .join('\n\n')
    .slice(0, MAX_FACTS_SOURCE_CHARS);
}
