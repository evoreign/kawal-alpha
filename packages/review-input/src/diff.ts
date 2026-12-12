/** One file's part of a unified diff, with the path it belongs to. */
export interface DiffSection {
  /** The path after the change (or before it, for a deleted file). */
  readonly path: string;
  /** The section's text, from its `diff --git` line to the line before the next section. */
  readonly text: string;
}

const HEADER = 'diff --git ';

/** The path on a `--- a/x` or `+++ b/x` line, or undefined for `/dev/null` and unrecognised lines. */
function pathOnMarker(line: string, marker: '--- a/' | '+++ b/'): string | undefined {
  return line.startsWith(marker) ? line.slice(marker.length) : undefined;
}

/** Falls back to the header when a section has no `---` / `+++` lines (a pure rename, a mode change). */
function pathFromHeader(header: string): string | undefined {
  const rest = header.slice(HEADER.length);
  const at = rest.lastIndexOf(' b/');
  return at < 0 ? undefined : rest.slice(at + ' b/'.length);
}

function sectionPath(lines: readonly string[]): string | undefined {
  let before: string | undefined;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      break;
    }
    const after = pathOnMarker(line, '+++ b/');
    if (after !== undefined) {
      return after;
    }
    before ??= pathOnMarker(line, '--- a/');
  }
  return before ?? (lines[0] === undefined ? undefined : pathFromHeader(lines[0]));
}

/**
 * Splits a unified diff (`git diff`) into one section per file, in the diff's own order. A section
 * for a binary file keeps no content: the model cannot read it, and it may be large.
 */
export function splitDiff(diff: string): DiffSection[] {
  const sections: DiffSection[] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (current[0]?.startsWith(HEADER) !== true) {
      current = [];
      return;
    }
    const binary = current.some(
      (line) => line.startsWith('Binary files ') || line.startsWith('GIT binary patch'),
    );
    const path = sectionPath(current);
    if (path !== undefined && !binary) {
      sections.push({ path, text: current.join('\n') });
    }
    current = [];
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith(HEADER)) {
      flush();
    }
    current.push(line);
  }
  flush();
  return sections;
}

/** What replaces a line that holds a secret, wherever the line appears. */
export const REDACTED_LINE = '[secret redacted]';

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

/**
 * Replaces the lines of one file's diff that hold a secret with a placeholder (SEC-12). `secretLines`
 * are lines of the new version: an added or context line at one of those numbers is hidden.
 * `removedSecretLines` are lines of the old version (the base scan's secret findings): a removed line
 * at one of those numbers is hidden, so replacing a hard-coded key with something else does not send
 * the old key. A removed line in the same block of changes as a hidden added line is hidden too: a
 * replaced secret takes the old value with it. The prefix of each line stays, so the diff still reads
 * as a diff.
 */
export function redactDiffSection(
  section: string,
  secretLines: ReadonlySet<number>,
  removedSecretLines: ReadonlySet<number> = new Set(),
): { readonly text: string; readonly redacted: number; readonly removedRedacted: number } {
  const lines = section.split('\n');
  let next = 0;
  let old = 0;
  let redacted = 0;
  let removedRedacted = 0;
  let removed: number[] = [];
  let hit = false;
  const endBlock = (): void => {
    if (hit) {
      for (const index of removed.filter((i) => lines[i] !== `-${REDACTED_LINE}`)) {
        lines[index] = `-${REDACTED_LINE}`;
        redacted += 1;
      }
    }
    removed = [];
    hit = false;
  };
  for (const [index, line] of lines.entries()) {
    const hunk = HUNK.exec(line);
    if (hunk?.[1] !== undefined && hunk[2] !== undefined) {
      endBlock();
      old = Number(hunk[1]);
      next = Number(hunk[2]);
    } else if (next > 0 || old > 0) {
      if (line.startsWith('-')) {
        if (removedSecretLines.has(old)) {
          lines[index] = `-${REDACTED_LINE}`;
          redacted += 1;
          removedRedacted += 1;
        }
        removed.push(index);
        old += 1;
      } else if (line.startsWith('+')) {
        if (secretLines.has(next)) {
          lines[index] = `+${REDACTED_LINE}`;
          redacted += 1;
          hit = true;
        }
        next += 1;
      } else if (line.startsWith(' ')) {
        endBlock();
        if (secretLines.has(next) || removedSecretLines.has(old)) {
          lines[index] = ` ${REDACTED_LINE}`;
          redacted += 1;
        }
        next += 1;
        old += 1;
      }
    }
  }
  endBlock();
  return { text: lines.join('\n'), redacted, removedRedacted };
}
