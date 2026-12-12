// The review context (FR-AI-15, SEC-12): unchanged documentation and functions reach the model only
// after the secrets scan has seen exactly those files, and their secret lines are replaced. gitleaks
// is a stand-in that reports a secret for every `SECRET=<value>` line of the files it is given and
// records which files it was given.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { CallGraph } from '@kawal/adapter-sdk';
import { REDACTED_LINE } from '@kawal/review-input';
import type { GitleaksTool } from '@kawal/secrets';

import { buildReviewContext } from '../src/review-context.ts';

const FAKE_GITLEAKS = (log: string): string => `
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [mode, ...args] = process.argv.slice(2);
if (args[0] === 'version') {
  process.stdout.write('v8.30.1\\n');
  process.exit(0);
}
if (mode === 'fail') {
  process.exit(3);
}
const view = args[1];
const report = args[args.indexOf('--report-path') + 1];
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
  );
const files = walk(view);
const hits = [];
for (const file of files) {
  readFileSync(file, 'utf8').split('\\n').forEach((line, i) => {
    const match = /SECRET=(\\S+)/.exec(line);
    if (match) {
      hits.push({ RuleID: 'generic-api-key', File: file, SymlinkFile: '', StartLine: i + 1,
        EndLine: i + 1, Match: line, Secret: match[1] });
    }
  });
}
writeFileSync(report, JSON.stringify(hits));
appendFileSync(${JSON.stringify(log)}, JSON.stringify(files.map((f) => path.relative(view, f).split(path.sep).join('/')).sort()) + '\\n');
`;

/** Low-entropy and clearly fake, so secret scanners on this repository don't flag the test. */
const SECRET = 'kawal-test-example-value-1234';

let base: string;
let log: string;
let tools: Record<'scan' | 'fail', GitleaksTool>;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'kawal-review-context-'));
  log = path.join(base, 'seen.log');
  const script = path.join(base, 'fake-gitleaks.mjs');
  await writeFile(script, FAKE_GITLEAKS(log));
  const tool = (mode: string): GitleaksTool => ({
    binary: process.execPath,
    prefixArgs: [script, mode],
    config: '/opt/kawal/gitleaks.toml',
    emptyIgnoreFile: '/opt/kawal/empty.gitleaksignore',
  });
  tools = { scan: tool('scan'), fail: tool('fail') };
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

let root: string;
let temp: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(base, 'repo-'));
  temp = await mkdtemp(path.join(base, 'tmp-'));
  await writeFile(log, '');
  const files: Record<string, string> = {
    'src/coupon.ts': 'export function applyCoupon() {\n  return 1;\n}\n',
    'src/route.ts': [
      'export function couponRoute(req) {',
      `  const key = 'SECRET=${SECRET}';`,
      '  return applyCoupon(req.code);',
      '}',
      '',
    ].join('\n'),
    'src/other.ts': `export function unrelated() {\n  return 'SECRET=${SECRET}';\n}\n`,
    'docs/coupons.md': [
      '# Coupons',
      '',
      '`applyCoupon` never gives a discount above the cap.',
      `Our key is SECRET=${SECRET} (do not share).`,
      '',
      'Unrelated paragraph.',
    ].join('\n'),
    'docs/other.md': `Nothing about it. SECRET=${SECRET}\n`,
  };
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
});

const graph: CallGraph = {
  functions: [
    { id: 'c', file: 'src/coupon.ts', name: 'applyCoupon', startLine: 1, endLine: 3 },
    { id: 'r', file: 'src/route.ts', name: 'couponRoute', startLine: 1, endLine: 4 },
    { id: 'o', file: 'src/other.ts', name: 'unrelated', startLine: 1, endLine: 3 },
  ],
  calls: [{ from: 'r', to: 'c' }],
  entries: [],
};

const input = (image: Parameters<typeof buildReviewContext>[0]['image']) => ({
  root,
  job: {
    identifiers: [] as string[],
    docFiles: ['docs/coupons.md', 'docs/other.md'],
  },
  changed: ['src/coupon.ts'],
  changedLines: { 'src/coupon.ts': [[2, 2] as const] },
  graphs: [graph],
  repositoryFiles: new Set(['src/coupon.ts', 'src/route.ts', 'src/other.ts']),
  image,
});

describe('SEC-12: the context is scanned for secrets before it can be sent', () => {
  it('scans exactly the files whose text enters the context, and hides their secret lines', async () => {
    const context = await buildReviewContext(input({ gitleaks: tools.scan, tempDir: temp }));
    expect(context.skipped).toBeUndefined();
    expect(context.docs.map((d) => d.file)).toEqual(['docs/coupons.md']);
    expect(context.code.map((c) => [c.role, c.name])).toEqual([['caller', 'couponRoute']]);
    // The scan saw those two files, and not the other documentation or the unrelated function.
    const runs = (await readFile(log, 'utf8')).trim().split('\n');
    expect(runs.map((r) => JSON.parse(r) as string[])).toEqual([
      ['docs/coupons.md', 'src/route.ts'],
    ]);
    expect(context.scannedFiles).toBe(2);
    // The secret is not in any text; its line was replaced and the rest of the file is kept.
    const everything = JSON.stringify(context);
    expect(everything).not.toContain(SECRET);
    expect(context.code[0]?.text).toContain(REDACTED_LINE);
    expect(context.code[0]?.text).toContain('applyCoupon(req.code)');
    expect(context.docs[0]?.text).toContain('never gives a discount above the cap');
  });

  it('returns no text at all when the secrets scan fails', async () => {
    const context = await buildReviewContext(input({ gitleaks: tools.fail, tempDir: temp }));
    expect(context.docs).toEqual([]);
    expect(context.code).toEqual([]);
    expect(context.scannedFiles).toBe(0);
    expect(context.skipped).toMatch(/secrets scan/u);
  });

  it('returns no text when there is no secrets scan to run (no sandbox image)', async () => {
    const context = await buildReviewContext(input(undefined));
    expect(context.docs).toEqual([]);
    expect(context.code).toEqual([]);
    expect(context.skipped).toMatch(/secrets scan/u);
  });

  it('never reads or sends a documentation file the change itself edits, or an env file', async () => {
    await writeFile(path.join(root, '.env'), `SECRET=${SECRET}\n`);
    const context = await buildReviewContext({
      ...input({ gitleaks: tools.scan, tempDir: temp }),
      job: { identifiers: [], docFiles: ['docs/coupons.md', '.env'] },
      changed: ['src/coupon.ts', 'docs/coupons.md'],
    });
    expect(context.docs).toEqual([]);
    expect(JSON.stringify(context)).not.toContain(SECRET);
  });

  it('never follows a committed symlink out of the checkout', async () => {
    const outside = path.join(base, `outside-${path.basename(root)}.md`);
    await writeFile(
      outside,
      `applyCoupon notes. SECRET=${SECRET}
`,
    );
    await symlink(outside, path.join(root, 'docs', 'linked.md'), 'file').catch(async () => {
      // Without symlink rights (Windows), a hard copy cannot test this; skip quietly.
    });
    const context = await buildReviewContext({
      ...input({ gitleaks: tools.scan, tempDir: temp }),
      job: { identifiers: ['applyCoupon'], docFiles: ['docs/linked.md'] },
    });
    expect(context.docs).toEqual([]);
    expect(JSON.stringify(context)).not.toContain('applyCoupon notes');
  });

  it('is deterministic', async () => {
    const a = await buildReviewContext(input({ gitleaks: tools.scan, tempDir: temp }));
    const b = await buildReviewContext(input({ gitleaks: tools.scan, tempDir: temp }));
    expect(b).toEqual(a);
  });
});
