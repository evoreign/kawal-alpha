import { stripHiddenChars } from '@kawal/core';

/**
 * Text from a repository (titles, paths, names, messages) is hostile (SEC-04, SEC-15). Before it goes
 * into a report it is made into one visible line with nothing a Markdown or HTML renderer would act
 * on: hidden characters removed, `<`, `>` and `&` as entities, backticks turned into quotes so the
 * text cannot close a code span or fence, and `@name` mentions wrapped in backticks so nobody is
 * pinged. Web addresses are shown as code and square brackets are escaped, so no link, image or
 * autolink can form (SEC-05). Cut to `max` characters.
 */
export function inline(text: string, max = 300): string {
  const clean = stripHiddenChars(text).text.replace(/\s+/gu, ' ').trim();
  // Web addresses are shown as code, so they cannot become a link, an autolink or an image source
  // (SEC-05); everything else is escaped. Square brackets are escaped so no `[x](url)`, `![x](url)`
  // or `[x]: url` can form.
  const escaped = clean
    .split(URL_PATTERN)
    .map((part, index) =>
      index % 2 === 1
        ? `\`${part.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/`/gu, "'")}\``
        : part
            .replace(/&/gu, '&amp;')
            .replace(/</gu, '&lt;')
            .replace(/>/gu, '&gt;')
            .replace(/`/gu, "'")
            .replace(/[[\]]/gu, (bracket) => `\\${bracket}`)
            .replace(/(^|[^\w@])@([A-Za-z0-9][\w-]*(?:\/[\w-]+)?)/gu, '$1`@$2`'),
    )
    .join('');
  if (escaped.length <= max) {
    return escaped;
  }
  // Backticks in the text were turned into quotes, so every backtick left is a code-span fence; a cut
  // inside a span leaves an odd count, and the span is closed so it cannot swallow what follows.
  const cut = `${escaped.slice(0, max - 1)}…`;
  return (cut.match(/`/gu) ?? []).length % 2 === 1 ? `${cut}\`` : cut;
}

/** Anything that looks like a web address or a script URL; captured so `split` keeps the matches. */
const URL_PATTERN = /((?:\b(?:https?|ftp|javascript|data|file):\/*|\bwww\.)[^\s]*)/giu;

/**
 * Text from a repository as an inline code span, kept exactly as written (a backtick in the code stays
 * a backtick): hidden characters removed, one line, cut to `max`, and a fence of backticks longer than
 * any run inside. Nothing inside a code span is rendered as Markdown, HTML or a mention.
 */
export function code(text: string, max = 300): string {
  const clean = stripHiddenChars(text).text.replace(/\s+/gu, ' ').trim();
  const cut = clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
  let longest = 0;
  for (const run of cut.match(/`+/gu) ?? []) {
    longest = Math.max(longest, run.length);
  }
  const fence = '`'.repeat(longest + 1);
  // A space inside the fence keeps a backtick at the edge of the text from merging with the fence.
  const pad = cut.startsWith('`') || cut.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${cut}${pad}${fence}`;
}

/** A fenced block whose fence is longer than any run of backticks inside it. */
export function fenced(content: string, language = 'markdown'): string {
  let longest = 0;
  for (const run of content.match(/`+/gu) ?? []) {
    longest = Math.max(longest, run.length);
  }
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${content}\n${fence}`;
}
