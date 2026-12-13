import { code, inline } from './markdown.ts';

/** An item of the AI review as the report shows it. The model wrote its text, so it is escaped here. */
export interface AiItemView {
  readonly file: string;
  readonly line: number;
  readonly quote: string;
  readonly problem: string;
  /** The lanes that reported it, for example `security`. */
  readonly lanes: readonly string[];
  readonly origin: 'llm' | 'static_llm_confirmed';
  /** The key `/kawal dismiss` takes (FR-AI-13); shown so a reader can dismiss the item. */
  readonly key?: string;
}

export interface AiSectionInput {
  readonly items: readonly AiItemView[];
  /** Items the list was limited to leave out. */
  readonly omitted: number;
  /** Items a person dismissed (FR-AI-13): hidden, and only counted. */
  readonly dismissed?: number;
  /** Of those, how many were hidden only because they restate a dismissed item (FR-AI-19). */
  readonly dismissedSimilar?: number;
  /** Files the AI lane did not read (or read only as a diff), and why: a cut is never silent. */
  readonly notReviewed: readonly { readonly path: string; readonly reason: string }[];
  readonly diffOnly: readonly string[];
  /** Lines hidden from the model because they hold a secret, per file: it never saw them. */
  readonly redacted?: readonly { readonly path: string; readonly lines: number }[];
}

/** The tag keeps the words the report promises (FR-AI-02); the icon says what kind of source it is. */
const TAG = {
  llm: '🤖 **[LLM]**',
  static_llm_confirmed: '🛡️🤖 **[static + LLM confirmed]**',
} as const;

const REASON_TEXT: Readonly<Record<string, string>> = {
  env_file: 'environment or key file',
  skipped: 'lock, generated or vendored file',
  binary: 'binary',
  too_large: 'too large',
  over_budget: 'over the size or chunk limit',
};

const MAX_LISTED_FILES = 10;

/**
 * The AI part of the review (FR-RPT-01, FR-AI-02): a callout that says what these items are, then
 * every item tagged with its origin, the line and the quoted code, and a plain statement of what the
 * AI did not read. It never calls the result clean: a model that reports nothing has found nothing,
 * not proved nothing. All text that came from the model or the repository is escaped: prose through
 * `inline`, file names and code through `code`, which keeps them exactly as written.
 */
export function renderAiSection(input: AiSectionInput): string {
  const lines: string[] = [
    '> [!NOTE]',
    '> **🤖 AI review [LLM]**: suspicions from a language model that read the diff and the changed files. They are not facts and they never block a merge. Check each one before acting.',
  ];
  const dismissed = input.dismissed ?? 0;
  const similar = Math.min(input.dismissedSimilar ?? 0, dismissed);
  if (input.items.length === 0) {
    lines.push(
      '',
      dismissed > 0
        ? 'Every item the AI review reported is dismissed.'
        : 'The AI review reported nothing in the files it read.',
    );
  } else {
    lines.push('');
    input.items.forEach((item, index) => {
      lines.push(
        `${String(index + 1)}. ${TAG[item.origin]} · ${inline(item.lanes.join(' + '), 40)} · ${code(`${item.file}:${String(item.line)}`, 220)}`,
        `   > ${inline(item.problem, 400)}`,
        `   >`,
        `   > ${code(item.quote, 200)}`,
        ...(item.key === undefined
          ? []
          : [`   >`, `   > Dismiss: ${code(`/kawal dismiss ${item.key}`, 80)}`]),
      );
    });
  }
  if (dismissed > 0) {
    lines.push(
      '',
      `${String(dismissed)} dismissed (\`/kawal undismiss <id>\` brings one back; a dismissed item returns if its quoted code changes).${similar > 0 ? ` ${String(similar)} of them ${similar === 1 ? 'is' : 'are'} hidden because ${similar === 1 ? 'it matches' : 'they match'} an item dismissed earlier on this pull request (same file, nearby line, similar claim): undismiss that one to see ${similar === 1 ? 'it' : 'them'} again.` : ''}`,
    );
  }
  if (input.omitted > 0) {
    lines.push(
      '',
      `${String(input.omitted)} more item${input.omitted === 1 ? '' : 's'} not shown.`,
    );
  }
  if (input.notReviewed.length > 0) {
    const listed = input.notReviewed
      .slice(0, MAX_LISTED_FILES)
      .map((f) => `${code(f.path, 200)} (${REASON_TEXT[f.reason] ?? inline(f.reason, 40)})`);
    const more = input.notReviewed.length - listed.length;
    lines.push(
      '',
      `Not read by the AI review: ${listed.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}.`,
    );
  }
  if (input.redacted !== undefined && input.redacted.length > 0) {
    const listed = input.redacted
      .slice(0, MAX_LISTED_FILES)
      .map((r) => `${code(r.path, 200)} (${String(r.lines)} line${r.lines === 1 ? '' : 's'})`);
    const more = input.redacted.length - listed.length;
    lines.push(
      '',
      `Lines with a secret were hidden from the AI review, and the rest of the file was read: ${listed.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}.`,
    );
  }
  if (input.diffOnly.length > 0) {
    const listed = input.diffOnly.slice(0, MAX_LISTED_FILES).map((f) => code(f, 200));
    lines.push('', `Read as a diff only (file too large): ${listed.join(', ')}.`);
  }
  return `${lines.join('\n')}\n`;
}
