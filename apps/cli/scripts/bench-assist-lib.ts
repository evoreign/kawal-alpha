// The pure parts of bench-assist.ts (prompts, reading the model's answer, scoring), kept apart so
// they are tested without a model or the network.

export interface SourceFile {
  readonly path: string;
  readonly content: string;
}

export interface ReportedIssue {
  readonly file: string;
  readonly line: number;
  readonly problem: string;
}

export interface Expected {
  readonly vulnerabilities: readonly { id: string; location: Span }[];
  readonly safe: readonly { id: string; location: Span }[];
}

interface Span {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}

/** An issue counts as pointing at a span when it is in the same file within this many lines. */
export const LINE_SLACK = 3;

const INSTRUCTION = `You are reviewing a change to a codebase. Find real problems: security flaws and logic mistakes where the code does something other than what it should. Do not report style, naming or missing tests. Do not report code that is correct.

Answer with ONLY a JSON array (no prose, no code fence). Each element: {"file": "<path as shown>", "line": <number>, "problem": "<one sentence>"}. Use [] if you find nothing.`;

/**
 * The prompt for one run. Arm A is the code alone; arm B adds Kawal's review report. The same
 * instruction and the same code in both, so any difference comes from the report.
 */
export function buildPrompt(files: readonly SourceFile[], report?: string): string {
  const code = files
    .map((file) => {
      const numbered = file.content
        .split('\n')
        .map((line, i) => `${String(i + 1).padStart(4)}  ${line}`)
        .join('\n');
      return `=== ${file.path} ===\n${numbered}`;
    })
    .join('\n\n');
  const extra =
    report === undefined
      ? ''
      : `\n\nA static analysis tool produced this report about the code. Its facts are reliable but its conclusions are not final; use it as a starting point and verify.\n\n<kawal_report>\n${report}\n</kawal_report>`;
  return `${INSTRUCTION}\n\n<code>\n${code}\n</code>${extra}`;
}

/** Reads the model's answer: the first JSON array in it, keeping only well-formed elements. */
export function parseIssues(answer: string): ReportedIssue[] {
  const start = answer.indexOf('[');
  const end = answer.lastIndexOf(']');
  if (start < 0 || end <= start) {
    return [];
  }
  let data: unknown;
  try {
    data = JSON.parse(answer.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(data)) {
    return [];
  }
  const issues: ReportedIssue[] = [];
  for (const item of data as unknown[]) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const { file, line, problem } = item as Record<string, unknown>;
    if (typeof file === 'string' && typeof line === 'number' && Number.isInteger(line)) {
      issues.push({ file, line, problem: typeof problem === 'string' ? problem : '' });
    }
  }
  return issues;
}

const near = (issue: ReportedIssue, span: Span): boolean =>
  issue.file === span.file &&
  issue.line >= span.startLine - LINE_SLACK &&
  issue.line <= span.endLine + LINE_SLACK;

export interface Score {
  /** Seeded problems an issue points at. */
  readonly found: readonly string[];
  readonly missed: readonly string[];
  /** Correct look-alikes ("twins") an issue points at: reported, so a wrong fix would follow. */
  readonly falseOnSafe: readonly string[];
  /** Issues that point at neither a seeded problem nor a look-alike. */
  readonly other: number;
}

export function score(issues: readonly ReportedIssue[], expected: Expected): Score {
  const found = expected.vulnerabilities
    .filter((v) => issues.some((issue) => near(issue, v.location)))
    .map((v) => v.id);
  // A report that hits a real problem belongs to it. A look-alike is reported only by another report
  // on its own lines exactly: look-alikes are written beside the real problems, so a looser rule
  // charged a correct report of the real problem as a false alarm.
  const real = (issue: ReportedIssue): boolean =>
    expected.vulnerabilities.some((v) => near(issue, v.location));
  const onSafe = (issue: ReportedIssue, s: Span): boolean =>
    issue.file === s.file && issue.line >= s.startLine && issue.line <= s.endLine;
  const falseOnSafe = expected.safe
    .filter((s) => issues.some((issue) => !real(issue) && onSafe(issue, s.location)))
    .map((s) => s.id);
  const pointsAtKnown = (issue: ReportedIssue): boolean =>
    real(issue) || expected.safe.some((s) => onSafe(issue, s.location));
  return {
    found,
    missed: expected.vulnerabilities.map((v) => v.id).filter((id) => !found.includes(id)),
    falseOnSafe,
    other: issues.filter((issue) => !pointsAtKnown(issue)).length,
  };
}
