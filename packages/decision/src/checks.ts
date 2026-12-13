import { compareNumbers, compareStrings, sha256Hex } from '@kawal/core';

import type { Lane } from './prompt.ts';
import type { RawItem } from './parse.ts';
import { matchDismissed } from './similar.ts';
import type { DismissedItem } from './similar.ts';

/** Where an item came from, as shown to the reader (FR-AI-02). */
export type Origin = 'llm' | 'static_llm_confirmed';

export interface ReviewItem {
  /** `AI-` and 12 hex characters of a hash of file, quote and lane: stable across pushes. */
  readonly id: string;
  readonly file: string;
  /** The line the quote is on, which is the line to show; it can differ from the line the model gave. */
  readonly line: number;
  readonly quote: string;
  readonly problem: string;
  /** The lanes that reported it, in lane order. */
  readonly lanes: readonly Lane[];
  readonly origin: Origin;
  /** The static finding this restates, when `origin` is `static_llm_confirmed`. */
  readonly staticId?: string;
  /** True when the line is in a changed hunk, so GitHub accepts an inline comment there. */
  readonly inline: boolean;
}

export type DropReason = 'file_not_in_change' | 'quote_too_short' | 'quote_not_found';

export interface Dropped {
  readonly item: RawItem;
  readonly lane: Lane;
  readonly reason: DropReason;
}

export interface StaticFinding {
  readonly id: string;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface CheckInput {
  /** The items of each lane's reply. */
  readonly replies: readonly { readonly lane: Lane; readonly items: readonly RawItem[] }[];
  /** The text of each changed file at the head, by path. */
  readonly files: ReadonlyMap<string, string>;
  /** Added or changed line numbers per path, from the diff: inline comments are possible only there. */
  readonly changedLines: ReadonlyMap<string, ReadonlySet<number>>;
  /**
   * A2: for a file that was sent as a diff only (no full text in `files`), its added lines by line
   * number. A quote matches only on those lines. A path in neither map is "not in the change".
   */
  readonly addedText?: ReadonlyMap<string, ReadonlyMap<number, string>>;
  /** Dismiss keys of items a person dismissed (FR-AI-13): removed before the cap, so others can show. */
  readonly dismissed?: ReadonlySet<string>;
  /**
   * FR-AI-19: the dismissed items of this pull request, as an earlier review showed them. A new item
   * that restates one (same file, nearby line, similar claim) is hidden and counted like a dismissed one.
   */
  readonly dismissedItems?: readonly DismissedItem[];
  readonly staticFindings: readonly StaticFinding[];
  /** At most this many items are returned; the rest are counted in `omitted`. Default 15. */
  readonly limit?: number;
}

export interface CheckResult {
  readonly items: readonly ReviewItem[];
  readonly dropped: readonly Dropped[];
  readonly omitted: number;
  /** The keys of the items removed because they were dismissed (A6), counted before the cap. */
  readonly dismissedKeys: readonly string[];
  /** FR-AI-19: how many of `dismissedKeys` were matched by place and claim, not by their own key. */
  readonly dismissedSimilar: number;
}

/** Lines within this distance are the same place: two lanes report one item. */
const SAME_PLACE = 3;
/** A quote shorter than this (after trimming) matches too many lines to say where the item is. */
const MIN_QUOTE_CHARS = 8;
const DEFAULT_LIMIT = 15;
const LANE_ORDER: Record<Lane, number> = { security: 0, logic: 1, combined: 2, lens: 3, rescue: 4 };

/** Collapses runs of whitespace so a quote copied with different indentation still matches. */
const squash = (text: string): string => text.replace(/\s+/gu, ' ').trim();

/**
 * The key a person dismisses an item by (FR-AI-13): `ai-` and 16 hex characters of a hash of the file
 * and the quoted code with whitespace squashed. The line is not part of it, so a line shift keeps the
 * key; changing the quoted code gives a new key, so the item comes back. The lane is not part of it
 * either: the same code reported by another lane is the same item.
 */
export function dismissKey(file: string, quote: string): string {
  return `ai-${sha256Hex(`${file}\n${squash(quote)}`).slice(0, 16)}`;
}

/**
 * The mechanical checks on the model's items (FR-AI-07), all in code: the file must be one of the
 * changed files; the quote must occur in it and decides the line (a model may name the line of the
 * consequence while the quote is the cause, so the item is placed by its quote, never by its
 * number); an item whose quote occurs nowhere is dropped; items of different lanes at the same
 * place are merged; an item at a static finding's place is marked `[static + LLM confirmed]`. The
 * model has no say in origin, order or whether an item shows: invented text cannot reach a report.
 */
export function checkItems(input: CheckInput): CheckResult {
  const dropped: Dropped[] = [];
  const placed: { raw: RawItem; lane: Lane; line: number; quote: string }[] = [];
  const lines = new Map<string, readonly { readonly number: number; readonly text: string }[]>();
  for (const { lane, items } of input.replies) {
    for (const raw of items) {
      const text = input.files.get(raw.file);
      const added = input.addedText?.get(raw.file);
      if (text === undefined && added === undefined) {
        dropped.push({ item: raw, lane, reason: 'file_not_in_change' });
        continue;
      }
      const wanted = squash(raw.quote.split('\n')[0] ?? '');
      if (wanted.length < MIN_QUOTE_CHARS) {
        dropped.push({ item: raw, lane, reason: 'quote_too_short' });
        continue;
      }
      let fileLines = lines.get(raw.file);
      if (fileLines === undefined) {
        fileLines =
          text === undefined
            ? [...(added ?? [])]
                .map(([number, line]) => ({ number, text: squash(line) }))
                .sort((a, b) => a.number - b.number)
            : text.split(/\r?\n/u).map((line, i) => ({ number: i + 1, text: squash(line) }));
        lines.set(raw.file, fileLines);
      }
      const matches = fileLines.flatMap((l) => (l.text.includes(wanted) ? [l.number] : []));
      const nearest = matches.sort(
        (a, b) => compareNumbers(Math.abs(a - raw.line), Math.abs(b - raw.line)) || a - b,
      )[0];
      if (nearest === undefined) {
        dropped.push({ item: raw, lane, reason: 'quote_not_found' });
      } else {
        placed.push({ raw, lane, line: nearest, quote: wanted });
      }
    }
  }

  // Merge reports of the same place; the first by lane order, then position, is the one kept.
  placed.sort(
    (a, b) =>
      compareStrings(a.raw.file, b.raw.file) ||
      compareNumbers(LANE_ORDER[a.lane], LANE_ORDER[b.lane]) ||
      compareNumbers(a.line, b.line) ||
      compareStrings(a.quote, b.quote),
  );
  const merged: { first: (typeof placed)[number]; lanes: Lane[] }[] = [];
  for (const entry of placed) {
    const same = merged.find(
      (m) =>
        m.first.raw.file === entry.raw.file && Math.abs(m.first.line - entry.line) <= SAME_PLACE,
    );
    if (same === undefined) {
      merged.push({ first: entry, lanes: [entry.lane] });
    } else if (!same.lanes.includes(entry.lane)) {
      same.lanes.push(entry.lane);
    }
  }

  const items = merged.map(({ first, lanes }): ReviewItem => {
    const restated = input.staticFindings
      .filter(
        (s) =>
          // Only a finding on the quoted line itself confirms an item; "near" is not "the same".
          s.file === first.raw.file && first.line >= s.startLine && first.line <= s.endLine,
      )
      .sort((a, b) => compareStrings(a.id, b.id))[0];
    return {
      id: `AI-${sha256Hex(`${first.raw.file}\n${first.quote}\n${first.lane}`).slice(0, 12)}`,
      file: first.raw.file,
      line: first.line,
      quote: first.quote,
      problem: first.raw.problem,
      lanes,
      origin: restated === undefined ? 'llm' : 'static_llm_confirmed',
      ...(restated === undefined ? {} : { staticId: restated.id }),
      inline: input.changedLines.get(first.raw.file)?.has(first.line) === true,
    };
  });
  // Confirmed items first, then by lane, then by place: the order a reader should meet them in.
  items.sort(
    (a, b) =>
      compareNumbers(
        a.origin === 'static_llm_confirmed' ? 0 : 1,
        b.origin === 'static_llm_confirmed' ? 0 : 1,
      ) ||
      compareNumbers(LANE_ORDER[a.lanes[0] ?? 'combined'], LANE_ORDER[b.lanes[0] ?? 'combined']) ||
      compareStrings(a.file, b.file) ||
      compareNumbers(a.line, b.line),
  );
  // A6: dismissed items go first, so the cap counts only what a reader can see.
  const dismissed = input.dismissed;
  const dismissedKeys: string[] = [];
  let dismissedSimilar = 0;
  const earlier = (input.dismissedItems ?? []).filter((d) => dismissed?.has(d.key) === true);
  const open =
    dismissed === undefined
      ? items
      : items.filter((item) => {
          const key = dismissKey(item.file, item.quote);
          if (dismissed.has(key)) {
            dismissedKeys.push(key);
            return false;
          }
          const same = matchDismissed(item, earlier);
          if (same !== undefined) {
            dismissedKeys.push(same.key);
            dismissedSimilar += 1;
            return false;
          }
          return true;
        });
  const limit = input.limit ?? DEFAULT_LIMIT;
  return {
    items: open.slice(0, limit),
    dropped,
    omitted: Math.max(0, open.length - limit),
    dismissedKeys,
    dismissedSimilar,
  };
}
