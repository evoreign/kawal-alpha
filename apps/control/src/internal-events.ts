/**
 * The event name of a re-check Kawal queues for itself (FR-PR-10). It never comes from GitHub: the
 * webhook server refuses it, and the delivery IDs that start with `RECHECK_ID_PREFIX`, so nobody
 * can queue one from outside.
 */
export const RECHECK_EVENT = 'kawal_recheck';
export const RECHECK_ID_PREFIX = 'recheck-';
