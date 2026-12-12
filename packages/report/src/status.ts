/**
 * Where a review stands (FR-RPT-04). Every summary comment, check summary and review report starts
 * with exactly one of these lines, so static results are never mistaken for AI results, and a review
 * that is still running is never mistaken for a finished one.
 */
export type ReviewStatus =
  | { readonly state: 'ai_off' }
  | { readonly state: 'ai_separate' }
  | { readonly state: 'ai_running' }
  | { readonly state: 'ai_done' }
  | { readonly state: 'ai_skipped' }
  | { readonly state: 'ai_partial'; readonly reason: string }
  | { readonly state: 'ai_unavailable'; readonly reason: string };

export function statusLine(status: ReviewStatus): string {
  switch (status.state) {
    case 'ai_off':
      return '✅ Static analysis complete (AI review is off for this repository).';
    case 'ai_separate':
      return '✅ Static analysis complete · 🤖 AI review runs as its own check ("Kawal AI review") and never changes this verdict.';
    case 'ai_running':
      return '⚡ Static analysis complete · 🤖 AI review in progress. Results below are deterministic; AI findings will be added here (usually 2–4 min).';
    case 'ai_done':
      return '✅ Static analysis + AI review complete · AI items are marked [LLM]. Verify them before acting.';
    case 'ai_skipped':
      return '✅ Static analysis complete · AI review skipped: no file in this change could be reviewed.';
    case 'ai_partial':
      return `⚡ Static analysis complete · ⚠️ AI review stopped early (${oneLine(status.reason)}): the AI items below are partial. Static results are final.`;
    case 'ai_unavailable':
      return `⚡ Static analysis complete · ⚠️ AI review unavailable (${oneLine(status.reason)}). Static results are final.`;
  }
}

/** The reason is shown inside a sentence: one line, no markup characters, bounded. */
function oneLine(reason: string): string {
  // Control characters (C0 and C1) and every kind of whitespace become single spaces.
  let spaced = '';
  for (const char of reason) {
    const code = char.codePointAt(0) ?? 0;
    spaced += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : char;
  }
  spaced = spaced.replace(/\s+/gu, ' ');
  return (
    spaced
      .replace(/[`<>&[\]()*_~|#@\\]/gu, '')
      .trim()
      .slice(0, 80) || 'unknown reason'
  );
}
