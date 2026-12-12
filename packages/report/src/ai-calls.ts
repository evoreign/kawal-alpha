import { compareStrings } from '@kawal/core';

import { code, inline } from './markdown.ts';

/**
 * One model call as the audit report shows it (FR-AI-08). It has no field for the prompt, the reply or
 * the provider's message, so none can be rendered: a failed call carries only its KIND.
 */
export interface AiCallView {
  readonly headSha: string;
  /** Index of the chunk the call covered; undefined for records written before it was kept. */
  readonly chunk?: number;
  readonly lane: string;
  /** The pinned model id. */
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly cached: boolean;
  readonly retried: boolean;
  readonly outcome: 'ok' | 'malformed' | 'provider_error' | 'refused_budget';
  /** For a failed call: rate_limited, timeout, ... Never the provider's message. */
  readonly failureKind?: string;
}

const MAX_ROWS = 200;
const FAILURE_KINDS = new Set([
  'rate_limited',
  'out_of_credits',
  'unauthorized',
  'timeout',
  'unreachable',
  'provider_error',
]);
const OUTCOMES = new Set(['ok', 'malformed', 'provider_error', 'refused_budget']);

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Reads a stored call record (JSON from the state database) into the view. Only known fields are
 * copied; `detail` (which holds the provider's words) is read only to take the failure kind from
 * its first word. Returns undefined for a record that is not an object with a lane and a model.
 */
export function parseAiCallRecord(headSha: string, json: string): AiCallView | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const { lane, model } = r;
  if (typeof lane !== 'string' || typeof model !== 'string') {
    return undefined;
  }
  const rawOutcome = r.outcome;
  const outcome =
    typeof rawOutcome === 'string' && OUTCOMES.has(rawOutcome)
      ? (rawOutcome as AiCallView['outcome'])
      : 'provider_error';
  let failureKind: string | undefined;
  if (outcome === 'provider_error') {
    const detail = r.detail;
    const match = typeof detail === 'string' ? /^([a-z_]{1,40})\b/.exec(detail) : null;
    // Only a known kind is shown; the provider's own words never reach the report.
    failureKind = FAILURE_KINDS.has(match?.[1] ?? '') ? match?.[1] : 'unknown';
  } else if (outcome !== 'ok') {
    failureKind = outcome;
  }
  const chunk = r.chunk;
  return {
    headSha,
    ...(typeof chunk === 'number' ? { chunk } : {}),
    lane,
    model,
    inputTokens: num(r.inputTokens),
    outputTokens: num(r.outputTokens),
    costUsd: num(r.costUsd),
    cached: r.cached === true,
    retried: r.retried === true,
    outcome,
    ...(failureKind === undefined ? {} : { failureKind }),
  };
}

const usd = (n: number): string => `$${n.toFixed(4)}`;

function outcomeText(c: AiCallView): string {
  const base = c.outcome === 'ok' ? 'ok' : `failed (${inline(c.failureKind ?? c.outcome, 40)})`;
  return c.retried ? `${base}, retried` : base;
}

/**
 * The AI model calls of a pull request's review (FR-AI-08), sorted by head commit, chunk, lane and
 * model so the same records always give the same text. Totals cover every call, also those past the
 * row limit.
 */
export function renderAiCalls(calls: readonly AiCallView[]): string {
  const lines = ['## AI model calls'];
  if (calls.length === 0) {
    lines.push('- No AI model call was recorded for this pull request.');
    return `${lines.join('\n')}\n`;
  }
  const sorted = calls.toSorted(
    (a, b) =>
      compareStrings(a.headSha, b.headSha) ||
      (a.chunk ?? -1) - (b.chunk ?? -1) ||
      compareStrings(a.lane, b.lane) ||
      compareStrings(a.model, b.model) ||
      compareStrings(a.outcome, b.outcome) ||
      a.inputTokens - b.inputTokens,
  );
  for (const c of sorted.slice(0, MAX_ROWS)) {
    lines.push(
      `- ${code(c.headSha.slice(0, 12), 20)} chunk ${c.chunk === undefined ? '?' : String(c.chunk)} · ${inline(c.lane, 40)} · ${code(c.model, 120)} · ${String(c.inputTokens)} in / ${String(c.outputTokens)} out tokens · ${usd(c.costUsd)} · cache ${c.cached ? 'hit' : 'miss'} · ${outcomeText(c)}`,
    );
  }
  if (sorted.length > MAX_ROWS) {
    lines.push(
      `- … and ${String(sorted.length - MAX_ROWS)} more calls (not listed here; counted in the totals)`,
    );
  }
  const sum = (f: (c: AiCallView) => number): number => calls.reduce((t, c) => t + f(c), 0);
  const failed = calls.filter((c) => c.outcome !== 'ok').length;
  lines.push(
    `- Total: ${String(calls.length)} calls, ${String(sum((c) => c.inputTokens))} in / ${String(sum((c) => c.outputTokens))} out tokens, ${usd(sum((c) => c.costUsd))}, ${String(calls.filter((c) => c.cached).length)} cache hits, ${String(failed)} failed`,
  );
  return `${lines.join('\n')}\n`;
}
