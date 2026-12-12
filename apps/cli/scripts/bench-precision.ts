// How many of Kawal's findings on a real application are right (FR-TAINT-01, FR-SEC-01). Not a
// test: it needs a checkout and a scan of it. Run by hand:
//
//   pnpm kawal scan /tmp/juice > /tmp/juice-scan.json
//   pnpm --filter @kawal/app-cli bench:precision -- juice-shop /tmp/juice-scan.json
//
// `precision-labels.json` holds a verdict (TP or FP) for each finding in the application's own code,
// read by hand at the commit named there. Findings in sample snippets, tests, and vendored code
// are counted apart: they are real code, but not what a review of the application is about. A
// finding with no label is listed and not counted, so a new finding never improves the number
// silently. Dependency findings are not part of this measure.
import { readFileSync } from 'node:fs';

interface Label {
  readonly file: string;
  readonly rule: string;
  readonly line: number;
  readonly verdict: 'TP' | 'FP';
  readonly note?: string;
}
interface Finding {
  readonly kind: string;
  readonly location: { readonly file: string; readonly startLine: number };
  readonly evidence: readonly { readonly ruleId?: string }[];
}

function bucket(file: string): 'sample' | 'test' | 'vendored' | 'app' {
  if (file.startsWith('data/static/codefixes/')) {
    return 'sample';
  }
  if (/^test\/|\/test\/|\.(?:spec|test)\.[jt]s$/.test(file)) {
    return 'test';
  }
  return file.includes('/vendor/') ? 'vendored' : 'app';
}

const [name, scanFile] = process.argv.slice(2);
if (name === undefined || scanFile === undefined) {
  process.stderr.write('usage: bench-precision <juice-shop|nodegoat> <kawal scan json>\n');
  process.exit(2);
}
const all = JSON.parse(
  readFileSync(new URL('precision-labels.json', import.meta.url), 'utf8'),
) as Record<string, { commit: string; findings: Label[] }>;
const labels = all[name]?.findings;
if (labels === undefined) {
  process.stderr.write(`no labels for ${name}\n`);
  process.exit(2);
}
const scan = JSON.parse(readFileSync(scanFile, 'utf8')) as { findings: Finding[] };
const counts = { TP: 0, FP: 0, unlabeled: 0, sample: 0, test: 0, vendored: 0 };
const unlabeled: string[] = [];
const wrong: string[] = [];
for (const finding of scan.findings.filter((f) => f.kind !== 'dep_cve')) {
  const { file, startLine } = finding.location;
  const rule = finding.evidence[0]?.ruleId ?? finding.kind;
  const where = bucket(file);
  if (where !== 'app') {
    counts[where] += 1;
    continue;
  }
  const label = labels.find((l) => l.file === file && l.rule === rule && l.line === startLine);
  if (label === undefined) {
    counts.unlabeled += 1;
    unlabeled.push(`${file}:${String(startLine)} ${rule}`);
  } else {
    counts[label.verdict] += 1;
    if (label.verdict === 'FP') {
      wrong.push(
        `${file}:${String(startLine)} ${rule}${label.note === undefined ? '' : ` (${label.note})`}`,
      );
    }
  }
}
const scored = counts.TP + counts.FP;
process.stdout.write(
  `${name} (${all[name]?.commit ?? '?'}): application code ${String(counts.TP)} right, ${String(counts.FP)} wrong` +
    (scored === 0 ? '' : `, precision ${String(Math.round((100 * counts.TP) / scored))}%`) +
    `\n  outside the application: ${String(counts.sample)} in sample snippets, ${String(counts.test)} in tests, ${String(counts.vendored)} in vendored code\n`,
);
for (const line of wrong) {
  process.stdout.write(`  wrong: ${line}\n`);
}
for (const line of unlabeled) {
  process.stdout.write(`  UNLABELED: ${line}\n`);
}
process.exit(counts.unlabeled === 0 ? 0 : 1);
