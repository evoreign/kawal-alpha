// Public API of @kawal/review-input. Export only what other packages need; everything else stays internal.
export { buildReviewInput, DEFAULT_LIMITS, MAX_OTHER_FILES, withOtherFiles } from './build.ts';
export type {
  ChangedFile,
  Limits,
  NotReviewedReason,
  OtherFile,
  OtherFileStatus,
  ReviewChunk,
  ReviewedFile,
  ReviewInput,
  ReviewInputOptions,
  SecretLocation,
} from './build.ts';
export { REDACTED_LINE, redactDiffSection, splitDiff } from './diff.ts';
export type { DiffSection } from './diff.ts';
export { parseReviewInput } from './validate.ts';
export { addedLines } from './lines.ts';
export {
  changedFunctions,
  changedIdentifiers,
  CONTEXT_KINDS,
  CONTEXT_LIMITS,
  contextBlocks,
  cutCode,
  findRemovedChecks,
  isDocPath,
  planCode,
  selectDocs,
  symbolsOf,
} from './context.ts';
export type {
  CodeCandidate,
  ContextBlock,
  ContextCode,
  ContextDoc,
  ContextKind,
  FunctionRef,
  RemovedCheck,
  ReviewContext,
  Symbols,
} from './context.ts';
export { INTENT_LIMITS, redactSecretLines, statedIntent } from './intent.ts';
export type { StatedIntent } from './intent.ts';
