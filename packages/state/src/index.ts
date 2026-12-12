// Public API of @kawal/state. Export only what other packages need; everything else stays internal.
export { ServiceState } from './inbox.ts';
export type {
  AiRememberedItem,
  AnalysisClaim,
  Delivery,
  IgnoreRecord,
  OpenAiCheck,
  PullRef,
  ReportedFinding,
} from './inbox.ts';
export {
  NO_OUTCOMES,
  OUTCOME_WINDOW_MS,
  classifyAiItems,
  classifyStaticFindings,
  summarizeOutcomes,
} from './outcomes.ts';
export type {
  OutcomeCounts,
  OutcomeSummary,
  OutcomeTotals,
  PullOutcome,
  StoredStaticFinding,
} from './outcomes.ts';
