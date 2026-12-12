// Kawal against Contrast's vulnpy (FR-TAINT-01). Not a test: it needs a checkout of vulnpy and a scan
// of it. Run by hand:
//
//   git clone --depth 1 https://github.com/Contrast-Security-OSS/vulnpy.git /tmp/vulnpy
//   pnpm kawal scan /tmp/vulnpy > /tmp/vulnpy-scan.json
//   pnpm --filter @kawal/app-cli bench:vulnpy -- /tmp/vulnpy /tmp/vulnpy-scan.json
//
// vulnpy is a library of deliberately vulnerable Python functions. Each module of
// `src/vulnpy/trigger/` is one weakness (cmdi, sqli, pt, ssrf, ...) and each `def do_*` in it is a
// way to trigger that weakness with a user-supplied value. The structure is the answer key: one
// flaw per `do_*` function, its weakness named by the module. A flaw counts as found when Kawal
// reports a finding inside the function. The web apps in `src/vulnpy/<framework>/` call the
// functions with request data, so most flows cross files.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

interface Finding {
  readonly kind: string;
  readonly location: {
    readonly file: string;
    readonly startLine: number;
    readonly endLine: number;
  };
  readonly evidence: readonly { readonly ruleId?: string }[];
}

/**
 * The weakness of each module, and whether a rule of ours is aimed at it. `in-scope`: command and
 * code execution, SQL injection, path traversal, request forgery, XSS, deserialization.
 * `not-aimed`: XML and XPath handling, regular-expression denial of service, weak hashing and
 * randomness, and parameter pollution, for which Kawal has no rule yet or only a partial one.
 */
const MODULES: Readonly<Record<string, 'in-scope' | 'not-aimed'>> = {
  cmdi: 'in-scope',
  sqli: 'in-scope',
  pt: 'in-scope',
  ssrf: 'in-scope',
  xss: 'in-scope',
  unsafe_code_exec: 'in-scope',
  deserialization: 'in-scope',
  xxe: 'not-aimed',
  xpath: 'not-aimed',
  redos: 'not-aimed',
  hash: 'not-aimed',
  rand: 'not-aimed',
  parameter_pollution: 'not-aimed',
};

const [root, scanFile] = process.argv.slice(2);
if (root === undefined || scanFile === undefined) {
  process.stderr.write('usage: bench-vulnpy <vulnpy checkout> <kawal scan json>\n');
  process.exit(2);
}
const scan = JSON.parse(readFileSync(scanFile, 'utf8')) as { findings: Finding[] };
const triggers = 'src/vulnpy/trigger';
const rows: string[] = [];
const totals = new Map<string, { found: number; total: number }>();
for (const name of readdirSync(path.join(root, triggers)).toSorted()) {
  const module = name.replace(/\.py$/, '');
  const scope = MODULES[module];
  if (!name.endsWith('.py') || scope === undefined) {
    continue;
  }
  const file = `${triggers}/${name}`;
  const lines = readFileSync(path.join(root, file), 'utf8').split('\n');
  // A function runs from its `def` to the line before the next unindented statement.
  const functions = lines.flatMap((text, index) => {
    const def = /^def (do_\w+)\(/.exec(text);
    if (def?.[1] === undefined) {
      return [];
    }
    const next = lines.findIndex((l, i) => i > index && /^\S/.test(l));
    return [{ name: def[1], start: index + 1, end: next === -1 ? lines.length : next }];
  });
  let found = 0;
  const missed: string[] = [];
  for (const fn of functions) {
    const hit = scan.findings.some(
      (f) =>
        f.kind !== 'dep_cve' &&
        f.location.file === file &&
        f.location.startLine <= fn.end &&
        f.location.endLine >= fn.start,
    );
    found += hit ? 1 : 0;
    if (!hit) {
      missed.push(fn.name);
    }
  }
  const tally = totals.get(scope) ?? { found: 0, total: 0 };
  tally.found += found;
  tally.total += functions.length;
  totals.set(scope, tally);
  rows.push(
    `| ${module} | ${scope} | ${String(found)} of ${String(functions.length)} | ${missed.join(', ')} |`,
  );
}
process.stdout.write(
  '| module | aimed at | found | missed functions |\n| --- | --- | --- | --- |\n',
);
process.stdout.write(`${rows.join('\n')}\n\n`);
for (const [scope, { found, total }] of [...totals].toSorted((a, b) => a[0].localeCompare(b[0]))) {
  process.stdout.write(`${scope}: ${String(found)} of ${String(total)} functions have a finding\n`);
}
