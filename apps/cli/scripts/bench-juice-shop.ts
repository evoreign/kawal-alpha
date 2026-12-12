// Kawal against OWASP Juice Shop's own answer key (FR-TAINT-01, FR-AUTH-04). Not a test: it needs a
// checkout of Juice Shop and a scan of it. Run by hand:
//
//   git clone --depth 1 https://github.com/juice-shop/juice-shop.git /tmp/juice
//   pnpm kawal scan /tmp/juice > /tmp/juice-scan.json
//   pnpm --filter @kawal/app-cli bench:juice -- /tmp/juice /tmp/juice-scan.json
//
// Juice Shop marks the lines of its deliberate flaws in the source: a comment
// `vuln-code-snippet vuln-line <challenge>` on the line. Those marks are the ground truth here, so
// the answer key is not ours. A flaw counts as found when Kawal reports a finding in the same file
// within MARGIN lines of the marked one. Each challenge is put in a class by hand (below), so the
// report says where Kawal is meant to see (injection, XSS, redirect, file and request forgery),
// where it only partly is (missing access control), and where it never is (configuration, logic).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const MARGIN = 3;

type Class = 'injection' | 'access-control' | 'other';

/**
 * The class of each challenge. `injection`: request data reaches a dangerous call, which Kawal's
 * rules are written for. `access-control`: a route or action missing a check, which Kawal sees
 * only as a route without the guard its siblings have. `other`: configuration, secrets in logic,
 * LLM prompts and business rules, which no rule of ours is aimed at.
 */
const CLASSES: Readonly<Record<string, Class>> = {
  loginAdminChallenge: 'injection',
  loginJimChallenge: 'injection',
  loginBenderChallenge: 'injection',
  unionSqlInjectionChallenge: 'injection',
  dbSchemaChallenge: 'injection',
  noSqlReviewsChallenge: 'injection',
  localXssChallenge: 'injection',
  restfulXssChallenge: 'injection',
  xssBonusChallenge: 'injection',
  redirectChallenge: 'injection',
  redirectCryptoCurrencyChallenge: 'injection',
  forgedReviewChallenge: 'access-control',
  changeProductChallenge: 'access-control',
  registerAdminChallenge: 'access-control',
  adminSectionChallenge: 'access-control',
  accessLogDisclosureChallenge: 'access-control',
  exposedMetricsChallenge: 'access-control',
  scoreBoardChallenge: 'access-control',
};

interface Flaw {
  readonly challenge: string;
  readonly file: string;
  readonly line: number;
}

interface Finding {
  readonly kind: string;
  readonly location: {
    readonly file: string;
    readonly startLine: number;
    readonly endLine: number;
  };
  readonly evidence: readonly { readonly ruleId?: string }[];
}

function sourceFiles(root: string, dir = ''): string[] {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = dir === '' ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      return ['node_modules', '.git', 'frontend', 'dist'].includes(entry.name)
        ? []
        : sourceFiles(root, relative);
    }
    return /\.(?:ts|js)$/.test(entry.name) && statSync(path.join(root, relative)).size < 1_000_000
      ? [relative]
      : [];
  });
}

/** The marked lines: `... vuln-code-snippet vuln-line a b` marks the line for challenges a and b. */
function readFlaws(root: string): Flaw[] {
  const flaws: Flaw[] = [];
  for (const file of sourceFiles(root)) {
    // The script that reads the marks quotes them; it is not an application file.
    if (file.startsWith('lib/') && file.includes('vulnCodeSnippet')) {
      continue;
    }
    for (const [index, text] of readFileSync(path.join(root, file), 'utf8').split('\n').entries()) {
      const mark = /vuln-code-snippet vuln-line ((?:\w+Challenge\s*)+)\s*$/.exec(text);
      for (const challenge of mark?.[1]?.trim().split(/\s+/) ?? []) {
        flaws.push({ challenge, file, line: index + 1 });
      }
    }
  }
  return flaws;
}

const [root, scanFile] = process.argv.slice(2);
if (root === undefined || scanFile === undefined) {
  process.stderr.write('usage: bench-juice-shop <juice-shop checkout> <kawal scan json>\n');
  process.exit(2);
}
const scan = JSON.parse(readFileSync(scanFile, 'utf8')) as { findings: Finding[] };
const flaws = readFlaws(root);
const near = (flaw: Flaw) =>
  scan.findings.filter(
    (f) =>
      f.kind !== 'dep_cve' &&
      f.location.file === flaw.file &&
      f.location.startLine - MARGIN <= flaw.line &&
      flaw.line <= f.location.endLine + MARGIN,
  );

const byClass = new Map<Class, { found: number; total: number }>();
const missed: string[] = [];
const lines: string[] = [];
for (const flaw of flaws.toSorted(
  (a, b) =>
    a.challenge.localeCompare(b.challenge) || a.file.localeCompare(b.file) || a.line - b.line,
)) {
  const cls = CLASSES[flaw.challenge] ?? 'other';
  const hit = near(flaw);
  const tally = byClass.get(cls) ?? { found: 0, total: 0 };
  tally.total += 1;
  tally.found += hit.length > 0 ? 1 : 0;
  byClass.set(cls, tally);
  const rules = [...new Set(hit.map((f) => f.evidence[0]?.ruleId ?? f.kind))].join(', ');
  lines.push(
    `| ${flaw.challenge} | ${cls} | ${flaw.file}:${String(flaw.line)} | ${hit.length > 0 ? `found (${rules})` : 'missed'} |`,
  );
  if (hit.length === 0) {
    missed.push(`${flaw.challenge} ${flaw.file}:${String(flaw.line)}`);
  }
}
process.stdout.write('| challenge | class | marked line | Kawal |\n| --- | --- | --- | --- |\n');
process.stdout.write(`${lines.join('\n')}\n\n`);
for (const [cls, { found, total }] of [...byClass].toSorted((a, b) => a[0].localeCompare(b[0]))) {
  process.stdout.write(
    `${cls}: ${String(found)} of ${String(total)} marked lines have a finding within ${String(MARGIN)} lines\n`,
  );
}
