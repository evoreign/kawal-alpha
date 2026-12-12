import { stripHiddenChars } from '@kawal/core';

import { REDACTED_LINE } from './diff.ts';

/** Caps on the pull request's stated intent (FR-AI-17): the title, and the whole block. */
export const INTENT_LIMITS = { titleChars: 200, totalChars: 2000 } as const;

/** The pull request's own words, cleaned for the prompt: what the author says the change does. */
export interface StatedIntent {
  /** `Title: ...` then the cleaned body; never longer than `INTENT_LIMITS.totalChars`. */
  readonly text: string;
  /** Hidden characters removed. */
  readonly hiddenRemoved: number;
  /** Lines replaced by the secret placeholder. */
  readonly redacted: number;
  /** HTML comments removed (they do not show on GitHub, so the reader never saw them). */
  readonly commentsRemoved: number;
  /** True when the text was cut at the cap. */
  readonly truncated: boolean;
}

/**
 * Shapes of credentials that may be pasted in a pull request description. The control plane has no
 * secrets scanner (gitleaks runs in the sandbox), so text that is not repository code is redacted by
 * line with these patterns: a matching line becomes the placeholder, as in the diff (ADR-017).
 */
const SECRET_SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/u,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/u,
  /\bsk-[A-Za-z0-9_-]{20,}\b/u,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/u,
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/u,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u,
  /[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/iu,
  /\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?[^\s"']{8,}/iu,
];

/** A run of 32 or more key characters with a digit, a capital and a small letter: a key with an unknown prefix. */
const looksRandom = (line: string): boolean =>
  line
    .split(/[^A-Za-z0-9+/_-]+/u)
    .some((run) => run.length >= 32 && /\d/u.test(run) && /[A-Z]/u.test(run) && /[a-z]/u.test(run));

/** Replaces each line that looks like it holds a secret with the placeholder. */
export function redactSecretLines(text: string): { text: string; redacted: number } {
  let redacted = 0;
  const lines = text.split('\n').map((line) => {
    if (looksRandom(line) || SECRET_SHAPES.some((shape) => shape.test(line))) {
      redacted += 1;
      return REDACTED_LINE;
    }
    return line;
  });
  return { text: lines.join('\n'), redacted };
}

/**
 * The stated-intent text (FR-AI-17): the pull request title and body from GitHub, with hidden
 * characters and HTML comments removed, secret-looking lines redacted, and capped. The result is
 * still untrusted text; the prompt builder fences it like the diff.
 */
export function statedIntent(title: string, body: string | null | undefined): StatedIntent {
  // Cut early (nothing past the cap is shown) so a huge body costs little to clean.
  const cleanTitle = stripHiddenChars(
    title.slice(0, 4 * INTENT_LIMITS.titleChars).replace(/\r\n?/gu, '\n'),
  );
  let comments = 0;
  const withoutComments = (body ?? '')
    .slice(0, 4 * INTENT_LIMITS.totalChars)
    .replace(/\r\n?/gu, '\n')
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, () => {
      comments += 1;
      return '';
    });
  const cleanBody = stripHiddenChars(withoutComments);
  const hidden = [...cleanTitle.removed, ...cleanBody.removed].reduce((n, r) => n + r.count, 0);
  const oneLineTitle = cleanTitle.text
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, INTENT_LIMITS.titleChars);
  const titleRedacted = redactSecretLines(oneLineTitle);
  const bodyRedacted = redactSecretLines(
    cleanBody.text
      .split('\n')
      .map((line) => line.trimEnd())
      .join('\n')
      .replace(/\n{3,}/gu, '\n\n')
      .trim(),
  );
  const full =
    bodyRedacted.text === ''
      ? `Title: ${titleRedacted.text}\n(no description)`
      : `Title: ${titleRedacted.text}\n\n${bodyRedacted.text}`;
  const marker = '\n[cut: the description is longer]';
  const truncated = full.length > INTENT_LIMITS.totalChars;
  const text = truncated
    ? `${full.slice(0, INTENT_LIMITS.totalChars - marker.length)}${marker}`
    : full;
  return {
    text,
    hiddenRemoved: hidden,
    redacted: titleRedacted.redacted + bodyRedacted.redacted,
    commentsRemoved: comments,
    truncated,
  };
}
