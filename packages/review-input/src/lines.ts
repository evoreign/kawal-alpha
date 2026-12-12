import { splitDiff } from './diff.ts';

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

/**
 * The line numbers (in the new version of each file) of the lines a unified diff adds. Inline
 * comments and check annotations can only be placed on lines the diff shows, so the control plane
 * uses this to tell an item it can anchor from one it can only list.
 */
export function addedLines(diff: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  for (const section of splitDiff(diff)) {
    const added = new Set<number>();
    let next = 0;
    for (const line of section.text.split('\n')) {
      const hunk = HUNK.exec(line);
      if (hunk?.[1] !== undefined) {
        next = Number(hunk[1]);
      } else if (next > 0) {
        if (line.startsWith('+')) {
          added.add(next);
          next += 1;
        } else if (line.startsWith(' ')) {
          next += 1;
        }
        // A removed line ('-') and the "\ No newline" marker do not advance the new side.
      }
    }
    result.set(section.path, new Set([...(result.get(section.path) ?? []), ...added]));
  }
  return result;
}
