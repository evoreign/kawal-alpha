/** One reported problem as the model wrote it, after the shape check and before the mechanical checks. */
export interface RawItem {
  readonly file: string;
  readonly line: number;
  readonly quote: string;
  readonly problem: string;
}

export type ParseResult =
  | { readonly ok: true; readonly items: readonly RawItem[]; readonly rejected: number }
  | { readonly ok: false; readonly error: string };

/** A reply longer than this is not read: an oversized reply is an attack or a runaway (SEC-04). */
export const MAX_REPLY_CHARS = 100_000;
/** More items than this from one call are cut: a reviewer that reports everything reports nothing. */
export const MAX_ITEMS_PER_CALL = 40;
const MAX_PROBLEM_CHARS = 600;
const MAX_QUOTE_CHARS = 400;

/**
 * Reads the model's reply (FR-AI-07): the first JSON array in the text, each element checked for
 * the four fields. An element that does not fit is counted in `rejected`, not repaired. A reply
 * with no readable array is `malformed`, with a message the caller may send back once for a retry;
 * after that it is recorded as malformed and the lane moves on.
 */
export function parseLaneReply(reply: string): ParseResult {
  if (reply.length > MAX_REPLY_CHARS) {
    return { ok: false, error: `The reply is longer than ${String(MAX_REPLY_CHARS)} characters.` };
  }
  const start = reply.indexOf('[');
  const end = reply.lastIndexOf(']');
  if (start < 0 || end <= start) {
    return { ok: false, error: 'The reply has no JSON array.' };
  }
  let data: unknown;
  try {
    data = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return { ok: false, error: 'The JSON array does not parse.' };
  }
  if (!Array.isArray(data)) {
    return { ok: false, error: 'The reply is not a JSON array.' };
  }
  const items: RawItem[] = [];
  let rejected = 0;
  for (const element of data as unknown[]) {
    const item = toItem(element);
    if (item === undefined || items.length >= MAX_ITEMS_PER_CALL) {
      rejected += 1;
    } else {
      items.push(item);
    }
  }
  return { ok: true, items, rejected };
}

function toItem(element: unknown): RawItem | undefined {
  if (typeof element !== 'object' || element === null) {
    return undefined;
  }
  const { file, line, quote, problem } = element as Record<string, unknown>;
  if (
    typeof file !== 'string' ||
    typeof line !== 'number' ||
    !Number.isInteger(line) ||
    line < 1 ||
    typeof quote !== 'string' ||
    typeof problem !== 'string'
  ) {
    return undefined;
  }
  const cleanQuote = quote.trim();
  const cleanProblem = problem.trim();
  if (file === '' || cleanQuote === '' || cleanProblem === '') {
    return undefined;
  }
  return {
    file,
    line,
    quote: cleanQuote.slice(0, MAX_QUOTE_CHARS),
    problem: cleanProblem.slice(0, MAX_PROBLEM_CHARS),
  };
}
