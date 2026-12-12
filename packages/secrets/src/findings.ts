import path from 'node:path';

import {
  compareStrings,
  computeFingerprint,
  computeRenameKey,
  isRepoPath,
  KawalError,
  scoreRisk,
  sha256Hex,
  validateGitleaksReport,
} from '@kawal/core';
import type { Finding, GitleaksFinding } from '@kawal/core';

import type { GitleaksRun } from './gitleaks.ts';

/** A gitleaks run, plus what turning it into findings needs. */
export interface SecretFindingsInput extends GitleaksRun {
  /** The files in scope; hits anywhere else are dropped. */
  readonly files: ReadonlySet<string>;
  /** Recorded in each finding's evidence, e.g. `gitleaks@8.30.1`. */
  readonly analyzer: string;
}

const CWE = 'CWE-798';
const DESCRIPTION_LIMIT = 300;

/**
 * Turns gitleaks' reports into findings (FR-SEC-01) that never contain the secret (FR-SEC-02):
 * only its type, location, a short preview (at most the first 4 characters), its length, and a
 * fingerprint built from a SHA-256 hash of the value. The reports' `Secret` and `Match` fields are
 * read here and nowhere else. The same secret found more than once in a file (same rule) is one
 * finding, reported at its first place with the others in the evidence. Throws
 * `SECRETS_OUTPUT_INVALID` when a report doesn't match its schema.
 */
export function secretFindings(input: SecretFindingsInput): Finding[] {
  const hits: GitleaksFinding[] = [];
  for (const report of input.reports) {
    const checked = validateGitleaksReport(report);
    if (!checked.ok) {
      const first = checked.error[0];
      throw new KawalError(
        'SECRETS_OUTPUT_INVALID',
        `The gitleaks report breaks its schema${first === undefined ? '' : ` (${first.path || '/'} ${first.message})`}.`,
      );
    }
    hits.push(...checked.value);
  }
  const byFingerprint = new Map<string, Finding[]>();
  for (const hit of hits) {
    const file = repoPathOf(hit, input.viewRoot);
    if (file === undefined || !input.files.has(file)) {
      continue;
    }
    const finding = toFinding(hit, file, input.analyzer);
    byFingerprint.set(finding.fingerprint, [
      ...(byFingerprint.get(finding.fingerprint) ?? []),
      finding,
    ]);
  }
  return [...byFingerprint.values()]
    .map((group) => withOtherLocations(group))
    .filter((finding): finding is Finding => finding !== undefined)
    .toSorted((a, b) => compareStrings(a.fingerprint, b.fingerprint));
}

/**
 * A short, safe preview of a secret: the first 4 characters of a long one, 2 of a medium one,
 * none of a short one, then "…". Enough to recognize a key's prefix (e.g. `ghp_`), never the key.
 */
export function redactSecret(secret: string): string {
  // Code points: a preview never splits a character. (Grapheme clusters would depend on the ICU
  // version, and output must not.)
  const characters = Array.from(secret);
  const shown = characters.length >= 16 ? 4 : characters.length >= 8 ? 2 : 0;
  return `${characters.slice(0, shown).join('')}…`;
}

/** The repository path of a hit: where its copy sits in the scanned folder. */
function repoPathOf(hit: GitleaksFinding, viewRoot: string): string | undefined {
  if (!path.isAbsolute(hit.File)) {
    return undefined;
  }
  const relative = path.relative(viewRoot, hit.File).split(path.sep).join('/');
  return isRepoPath(relative) ? relative : undefined;
}

/** The group's first place (by file, then line) as the finding; the other places as evidence. */
function withOtherLocations(group: readonly Finding[]): Finding | undefined {
  const sorted = group.toSorted(
    (a, b) =>
      compareStrings(a.location.file, b.location.file) ||
      a.location.startLine - b.location.startLine,
  );
  const first = sorted[0];
  if (first === undefined) {
    return undefined;
  }
  const key = (l: Finding['location']) => `${l.file}:${String(l.startLine)}`;
  const others = [...new Set(sorted.map((f) => key(f.location)))]
    .filter((k) => k !== key(first.location))
    .toSorted(compareStrings);
  if (others.length === 0) {
    return first;
  }
  const [evidence, ...rest] = first.evidence;
  return {
    ...first,
    evidence: [{ ...evidence, data: { ...evidence.data, otherLocations: others } }, ...rest],
  };
}

function toFinding(hit: GitleaksFinding, file: string, analyzer: string): Finding {
  const identity = {
    kind: 'secret',
    secretType: hit.RuleID,
    file,
    secretValueHash: sha256Hex(hit.Secret),
  } as const;
  const fingerprint = computeFingerprint(identity);
  // D1: a leaked secret is a base of 8.0, so a new one scores 80 and blocks (tier block). The shared
  // CWE-798 default of 7.5 would only warn. Old secrets never block a pull request (D3).
  const base = 8.0;
  // A secret in the code is exposed to anyone who can read the code: reachability doesn't apply.
  const { risk, tier, terms } = scoreRisk({ base, reachability: 'not_applicable' });
  return {
    id: `secret-${fingerprint.slice(0, 16)}`,
    fingerprint,
    kind: 'secret',
    coverageTier: 3,
    title: `Hard-coded secret (${hit.RuleID})`,
    cwe: [CWE],
    location: { file, startLine: hit.StartLine, endLine: Math.max(hit.EndLine, hit.StartLine) },
    evidence: [
      {
        analyzer,
        ruleId: hit.RuleID,
        data: {
          secretType: hit.RuleID,
          description: (hit.Description ?? '').slice(0, DESCRIPTION_LIMIT),
          preview: redactSecret(hit.Secret),
          length: Array.from(hit.Secret).length,
          // I3: what the finding keeps when only its file changes, so a rename can be followed.
          renameKey: computeRenameKey(identity),
          ...(hit.Entropy === undefined ? {} : { entropy: Math.round(hit.Entropy * 100) / 100 }),
        },
      },
    ],
    scores: {
      exposure: 'unknown',
      risk,
      inputs: { ...terms, severitySource: `cwe:${CWE}` },
    },
    decisions: [],
    tier,
    // A local full scan has no pull request: everything found is already in the code.
    status: 'baseline',
    introducedBy: 'base',
  };
}
