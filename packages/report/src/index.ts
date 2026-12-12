// Public API of @kawal/report. Export only what other packages need; everything else stays internal.
export { renderAudit } from './audit.ts';
export type { AuditInput } from './audit.ts';
export { code, fenced, inline } from './markdown.ts';
export { DEFAULT_MAX_CHARS, renderReview } from './review.ts';
export type { Review, ReviewInput } from './review.ts';
export { statusLine } from './status.ts';
export type { ReviewStatus } from './status.ts';
export { renderAiSection } from './ai-section.ts';
export type { AiItemView, AiSectionInput } from './ai-section.ts';
export { parseAiCallRecord, renderAiCalls } from './ai-calls.ts';
export type { AiCallView } from './ai-calls.ts';
