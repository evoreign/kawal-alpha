import { stripHiddenChars } from '@kawal/core';
import { redactSecretLines } from '@kawal/review-input';

import { dismissKey } from './checks.ts';

/** An item an earlier review of this pull request showed, as the state keeps it (FR-AI-18). */
export interface RememberedItem {
  readonly file: string;
  readonly line: number;
  readonly quote: string;
  readonly problem: string;
}

/** What the next review is told about earlier items: data only, capped, in a fixed order. */
export interface ReviewMemory {
  /** Not dismissed, and the quoted code is still in the new head: still open. */
  readonly open: readonly RememberedItem[];
  /** Dismissed by a person, the quoted code still there; `reason` is their free text (untrusted). */
  readonly dismissed: readonly (RememberedItem & { readonly reason: string })[];
}

export const MEMORY_LIMITS = {
  openItems: 10,
  dismissedItems: 10,
  quoteChars: 200,
  problemChars: 300,
  reasonChars: 200,
  totalChars: 4000,
} as const;

const squash = (text: string): string => text.replace(/\s+/gu, ' ').trim();

/** One line, hidden characters removed, secret-looking text redacted, capped. */
function oneLine(text: string, max: number): string {
  return redactSecretLines(squash(stripHiddenChars(text).text)).text.slice(0, max);
}

/**
 * Chooses what the next review is told about earlier items on this pull request (FR-AI-18), all in
 * code: an item counts only when its file is in `files` (the chunk's files at the new head) and its
 * quote, whitespace squashed, still occurs there. A fixed item (quote gone) is forgotten; a dismissed
 * item whose code changed is forgotten too, so it can come back. Sorted by file and line; capped.
 */
export function selectMemory(
  remembered: readonly RememberedItem[],
  dismissals: ReadonlyMap<string, string>,
  files: ReadonlyMap<string, string>,
): ReviewMemory {
  const squashedFiles = new Map([...files].map(([path, text]) => [path, squash(text)]));
  const present = [...remembered]
    .filter((item) => {
      const text = squashedFiles.get(item.file);
      const quote = squash(item.quote);
      return text !== undefined && quote.length >= 8 && text.includes(quote);
    })
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  const seen = new Set<string>();
  const open: RememberedItem[] = [];
  const dismissed: (RememberedItem & { reason: string })[] = [];
  for (const item of present) {
    const key = dismissKey(item.file, item.quote);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const reason = dismissals.get(key);
    if (reason === undefined) {
      if (open.length < MEMORY_LIMITS.openItems) {
        open.push(item);
      }
    } else if (dismissed.length < MEMORY_LIMITS.dismissedItems) {
      dismissed.push({ ...item, reason });
    }
  }
  return { open, dismissed };
}

/**
 * The memory block's body: each item on one line, every repository and person text cleaned and
 * capped, the dismissal reason in quotes after the words "a person wrote". Empty when there is
 * nothing to say.
 */
export function memoryText(memory: ReviewMemory): string {
  const item = (i: RememberedItem): string =>
    `- ${oneLine(i.file, 200)}:${String(i.line)} quote: "${oneLine(i.quote, MEMORY_LIMITS.quoteChars)}" problem: ${oneLine(i.problem, MEMORY_LIMITS.problemChars)}`;
  const parts = [
    ...(memory.open.length === 0
      ? []
      : [
          'Still open from an earlier review of this pull request (the quoted code is still there):',
          ...memory.open.map(item),
        ]),
    ...(memory.dismissed.length === 0
      ? []
      : [
          'Dismissed by a person on an earlier review (the quoted code is still there):',
          ...memory.dismissed.map(
            (d) =>
              `${item(d)} dismissal reason a person wrote: "${oneLine(d.reason, MEMORY_LIMITS.reasonChars)}"`,
          ),
        ]),
  ];
  const text = parts.join('\n');
  if (text.length <= MEMORY_LIMITS.totalChars) {
    return text;
  }
  // Cut at the last whole line under the cap; with no line break there, cut at the cap itself.
  const cut = text.lastIndexOf('\n', MEMORY_LIMITS.totalChars);
  return text.slice(0, cut > 0 ? cut : MEMORY_LIMITS.totalChars);
}
