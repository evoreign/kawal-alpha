// Public API of @kawal/decision. Export only what other packages need; everything else stays internal.
// The AI review lane (ADR-016, accepted): pure parts, the provider interface, and the OpenRouter provider
// behind a transport the control plane supplies. This package does no network I/O and never sees a key.
export { admit, cacheKey, DEFAULT_CAPS, estimateCostUsd } from './budget.ts';
export type { Admission, Caps, Price, Spent } from './budget.ts';
export { checkItems, dismissKey } from './checks.ts';
export { claimSimilarity, matchDismissed, NEAR_LINES, SIMILAR_CLAIM } from './similar.ts';
export type { DismissedItem } from './similar.ts';
export type {
  CheckInput,
  CheckResult,
  DropReason,
  Dropped,
  Origin,
  ReviewItem,
  StaticFinding,
} from './checks.ts';
export { MAX_ITEMS_PER_CALL, MAX_REPLY_CHARS, parseLaneReply } from './parse.ts';
export type { ParseResult, RawItem } from './parse.ts';
export { depthGate, DEPTH_FILES, DEPTH_RISK } from './depth.ts';
export {
  createRuleProvider,
  decisionCacheKey,
  gateOr,
  MAX_ASKS,
  MAX_STATE_CHARS,
  neutralAnswer,
  orderBy,
  RULE_VERSION,
} from './decide.ts';
export type {
  DecisionAnswer,
  DecisionAsk,
  DecisionFallback,
  DecisionProvider,
  DecisionPurpose,
  DecisionRequest,
  DecisionResult,
  Rule,
  RuleTable,
} from './decide.ts';
export { createJevProvider, JEV_MODEL, JEV_PATH } from './jev.ts';
export type { JevOptions } from './jev.ts';
export { codeLinesChanged, p75, SIZE_MIN_HISTORY, sizeGate } from './size.ts';
export type { SizeVerdict } from './size.ts';
export {
  buildOrderRequest,
  buildShadowRequest,
  DEPTH_OPTIONS,
  shadowLine,
  shadowOrder,
  shadowRules,
} from './shadow.ts';
export type { OrderItem, PullDescription } from './shadow.ts';
export type { DepthSignal, DepthVerdict } from './depth.ts';
export {
  buildLanePrompt,
  buildPassPrompt,
  MAX_PASS_ITEMS,
  PASS_KINDS,
  TEMPLATE_SET,
  TEMPLATE_SET_V2,
  V1_VARIANT,
  V2_VARIANT,
} from './prompt.ts';
export type {
  CoreLane,
  Lane,
  LanePrompt,
  PassKind,
  PromptContext,
  PromptVariant,
  ReportedItem,
} from './prompt.ts';
export { createOpenRouterProvider } from './openrouter.ts';
export type { Transport } from './openrouter.ts';
export { createFakeProvider, fakeReply } from './provider.ts';
export type {
  ModelFailure,
  ModelReply,
  ModelRequest,
  ModelResult,
  ReviewProvider,
} from './provider.ts';
export { reviewChunk, reviewPass } from './review.ts';
export type {
  AnswerCache,
  CallFailure,
  CallOutcome,
  CallRecord,
  ChunkReview,
  ReviewChunkOptions,
  ReviewPassOptions,
} from './review.ts';
export { MEMORY_LIMITS, memoryText, selectMemory } from './memory.ts';
export type { RememberedItem, ReviewMemory } from './memory.ts';
export {
  CLAIRIC_INPUT_USD_PER_TOKEN,
  CLAIRIC_MODEL,
  CLAIRIC_PATH,
  createClairicExtractor,
  FACT_FIELDS,
  factsRequestBody,
  factsTag,
  factsText,
  MAX_FACTS_SOURCE_CHARS,
  parseFacts,
} from './clairic.ts';
export type { ClairicOptions, FactsExtractor, FactsResult, ProjectFacts } from './clairic.ts';
