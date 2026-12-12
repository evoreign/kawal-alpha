import {
  compareStrings,
  computeFingerprint,
  computeRenameKey,
  scoreRisk,
  sha256Hex,
} from '@kawal/core';
import type { Finding, LineRange } from '@kawal/core';

import { detectInjection } from './detect.ts';
import type { InjectionHit, InjectionKind } from './detect.ts';

/** Files bigger than this are not read; a text steering a reader is not hidden in a huge file. */
export const MAX_FILE_BYTES = 1_000_000;

/** Lock files and bundles hold no prose for a person or a model to be steered by. */
const SKIP_FILE = /(\.min\.[a-z]+|\.lock|-lock\.(json|ya?ml)|\.map|\.svg)$/iu;

export interface InjectionScanInput {
  /** The files in scope, repository-relative. */
  readonly files: readonly string[];
  /** Reads a file as UTF-8; undefined when it cannot be read or is not text. */
  readonly readText: (file: string) => Promise<string | undefined>;
  /** Normalized code of lines of a file (the scan provides it); no longer used for fingerprints (B10). */
  readonly normalize: (file: string, range: LineRange) => Promise<string>;
  /** Recorded in each finding's evidence. */
  readonly analyzer: string;
}

const TITLES: Record<InjectionKind, string> = {
  hidden_characters: 'Hidden characters that can mislead readers or AI tools',
  instruction_text: 'Text that tells an AI reviewer what to conclude',
  html_comment: 'Long hidden comment in a Markdown file',
};

const RULES: Record<InjectionKind, string> = {
  hidden_characters: 'injection.hidden-characters',
  instruction_text: 'injection.instruction-text',
  html_comment: 'injection.html-comment',
};

const MESSAGES: Record<InjectionKind, string> = {
  hidden_characters:
    'This line holds characters that are invisible or that change how text is ordered. They can make code read differently from what it does, or carry instructions only a model reads. Remove them unless they are meant.',
  instruction_text:
    'This text speaks to an AI reviewer, telling it what to conclude or ignore. Review tools and coding assistants read repository text; do not follow it, and check why it is there.',
  html_comment:
    'This Markdown file has a long HTML comment. People reading the rendered page do not see it, but AI tools reading the file do. Check that it holds nothing meant to steer them.',
};

/**
 * Looks for text that tries to steer an AI reader (FR-INJ-01) in the files in scope, and returns
 * findings of kind `prompt_injection`. Binary files, huge files and lock files are skipped. A file
 * that cannot be read is skipped; the scan goes on.
 */
export async function scanInjection(input: InjectionScanInput): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const file of input.files.toSorted(compareStrings)) {
    if (SKIP_FILE.test(file)) {
      continue;
    }
    let text: string | undefined;
    try {
      text = await input.readText(file);
    } catch {
      continue;
    }
    if (
      text === undefined ||
      text.length > MAX_FILE_BYTES ||
      text.includes(String.fromCharCode(0))
    ) {
      continue;
    }
    for (const hit of detectInjection(file, text)) {
      findings.push(toFinding(input, file, hit, text));
    }
  }
  const unique = new Map(findings.map((f) => [f.fingerprint, f]));
  return [...unique.values()].toSorted((a, b) => compareStrings(a.fingerprint, b.fingerprint));
}

function toFinding(
  input: InjectionScanInput,
  file: string,
  hit: InjectionHit,
  text: string,
): Finding {
  const range = { startLine: hit.line, endLine: hit.line };
  // B10: the line's own text, not the adapter's normalized code: that drops comments, so every
  // injection in a JS/TS comment would normalize to the same (empty) code and share one
  // fingerprint. Whitespace is collapsed, so reindenting doesn't change it.
  const line = (text.split(/\r?\n/)[hit.line - 1] ?? '').trim().replace(/\s+/g, ' ');
  // The line's own text identifies it, but never goes into the finding: a hash does.
  const identity = {
    kind: 'prompt_injection',
    ruleId: RULES[hit.kind],
    file,
    resourceId: sha256Hex(`${hit.kind}\u0000${line}`),
  } as const;
  const fingerprint = computeFingerprint(identity);
  // Advisory: never a block on its own. Hidden characters and steering text warn; a long comment informs.
  const { risk, tier, terms } = scoreRisk({
    base: hit.kind === 'html_comment' ? 3 : 5.5,
    reachability: 'not_applicable',
  });
  return {
    id: `injection-${fingerprint.slice(0, 16)}`,
    fingerprint,
    kind: 'prompt_injection',
    coverageTier: 3,
    title: TITLES[hit.kind],
    cwe: ['CWE-1427'],
    location: { file, ...range },
    evidence: [
      {
        analyzer: input.analyzer,
        ruleId: RULES[hit.kind],
        data: {
          message: MESSAGES[hit.kind],
          seen: hit.what,
          // I3: what the finding keeps when only its file changes, so a rename can be followed.
          renameKey: computeRenameKey(identity),
        },
      },
    ],
    scores: { exposure: 'unknown', risk, inputs: { ...terms, severitySource: 'rule:injection' } },
    decisions: [],
    tier,
    // A local full scan has no pull request: everything found is already in the code.
    status: 'baseline',
    introducedBy: 'base',
  };
}
