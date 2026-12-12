/** Kinds of characters that are invisible or reorder text, and are used to hide instructions. */
export type HiddenKind = 'bidi' | 'zero_width' | 'tag' | 'control';

export interface HiddenText {
  /** The text with every hidden character removed. */
  readonly text: string;
  /** How many characters of each kind were removed, kinds in a fixed order. */
  readonly removed: readonly { readonly kind: HiddenKind; readonly count: number }[];
}

/** A character class from code points and inclusive ranges, so no invisible character is in this file. */
function characterClass(parts: readonly (number | readonly [number, number])[]): RegExp {
  const body = parts
    .map((part) =>
      typeof part === 'number'
        ? String.fromCodePoint(part)
        : `${String.fromCodePoint(part[0])}-${String.fromCodePoint(part[1])}`,
    )
    .join('');
  return new RegExp(`[${body}]`, 'gu');
}

// Bidirectional controls: ALM, LRM, RLM, embeddings and overrides, isolates.
const BIDI = characterClass([0x061c, 0x200e, 0x200f, [0x202a, 0x202e], [0x2066, 0x2069]]);
// Zero-width and invisible joiners, word joiner, byte order mark, Mongolian vowel separator, the
// soft hyphen, variation selectors (which can carry a payload after any character) and the Hangul
// fillers, which render as blank.
const ZERO_WIDTH = characterClass([
  0x00ad,
  0x115f,
  0x1160,
  0x180e,
  [0x200b, 0x200d],
  0x2060,
  0x3164,
  [0xfe00, 0xfe0f],
  0xfeff,
  0xffa0,
  [0xe0100, 0xe01ef],
]);
// Unicode "tag" characters, which render as nothing but can spell out text.
const TAG = characterClass([[0xe0000, 0xe007f]]);
// C0 and C1 controls other than tab, newline and carriage return.
const CONTROL = characterClass([[0x00, 0x08], 0x0b, 0x0c, [0x0e, 0x1f], [0x7f, 0x9f]]);

const KINDS: readonly (readonly [HiddenKind, RegExp])[] = [
  ['bidi', BIDI],
  ['zero_width', ZERO_WIDTH],
  ['tag', TAG],
  ['control', CONTROL],
];

/**
 * Removes characters that are invisible or that reorder text, and says what it removed. Text from a
 * repository or a pull request is hostile (SEC-04): it is cleaned before it reaches a report or a
 * model prompt, and the removal is reported so the attempt can be flagged. Ordinary non-English text
 * and emoji are left alone.
 *
 * The zero-width joiner (U+200D) also joins emoji sequences. Removing it splits a family emoji into
 * its parts but changes no meaning, and a joiner is also a way to hide text, so it is removed.
 */
export function stripHiddenChars(text: string): HiddenText {
  let clean = text;
  const removed: { kind: HiddenKind; count: number }[] = [];
  for (const [kind, pattern] of KINDS) {
    let count = 0;
    clean = clean.replace(pattern, () => {
      count += 1;
      return '';
    });
    if (count > 0) {
      removed.push({ kind, count });
    }
  }
  return { text: clean, removed };
}
