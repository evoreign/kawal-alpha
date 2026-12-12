import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isKawalError, validateFinding, whitespaceNormalizer } from '@kawal/core';
import type { Finding, LineRange } from '@kawal/core';

import { taintFindings } from './findings.ts';
import type { FileOwner } from './findings.ts';

// A platform-absolute folder, like the one Opengrep scans and reports paths under.
const VIEW = path.resolve('/work/view');
const RULESET = 'e'.repeat(64);
/** Code quoted by Opengrep in its report; it must never reach a finding. */
const QUOTED = 'kawal-test-quoted-code';

const PROXY = [
  "proxy.get('/proxy', async (req, res) => {",
  '  const response = await fetch(String(req.query.url));',
  '});',
  '',
].join('\n');

const FILES: Record<string, string> = {
  'src/proxy.ts': PROXY,
  'src/users.ts': [
    'db.query(`SELECT 1 ${a}`);',
    'db.query(`SELECT 1 ${a}`);',
    'db.query(`SELECT 2 ${b}`);',
    '',
  ].join('\n'),
};

const owners: Record<string, FileOwner> = {
  'src/proxy.ts': { adapterId: 'js-ts', coverageTier: 3 },
};

const result = (
  file: string,
  line: number,
  extra: { ruleId?: string; cwe?: string[]; sourceLine?: number } = {},
) => ({
  check_id: extra.ruleId ?? 'js-ts.ssrf.request-to-outbound-url',
  path: path.join(VIEW, ...file.split('/')),
  start: { line, col: 3, offset: 0 },
  end: { line, col: 40, offset: 0 },
  extra: {
    message: 'An outgoing request URL comes from request input.',
    metadata: {
      title: 'Outgoing request to a URL from request input',
      cwe: extra.cwe ?? ['CWE-918'],
    },
    severity: 'ERROR',
    lines: QUOTED,
    metavars: { $URL: { abstract_content: QUOTED } },
    ...(extra.sourceLine === undefined
      ? {}
      : {
          dataflow_trace: {
            taint_source: [
              'CliLoc',
              [
                {
                  path: path.join(VIEW, ...file.split('/')),
                  start: { line: extra.sourceLine, col: 39 },
                  end: { line: extra.sourceLine, col: 48 },
                },
                QUOTED,
              ],
            ],
          },
        }),
  },
});

/** Findings from `reports`, with `texts` as the files' contents (normalized like an adapter). */
const findingsOf = (
  reports: unknown[],
  {
    texts = FILES,
    files = Object.keys(texts),
    renamed = new Map<string, string>(),
  }: { texts?: Record<string, string>; files?: string[]; renamed?: Map<string, string> } = {},
): Promise<Finding[]> =>
  taintFindings({
    reports,
    viewRoot: VIEW,
    renamed,
    files: new Set(files),
    analyzer: 'opengrep@1.30.2',
    ruleset: RULESET,
    normalize: (file: string, range: LineRange) =>
      Promise.resolve(
        whitespaceNormalizer.normalizeSlice({ path: file, source: texts[file] ?? '', range }),
      ),
    ownerOf: (file) => owners[file],
  });

const report = (...results: unknown[]) => ({ version: '1.30.2', results, errors: [] });

describe('FR-TAINT-01: matches in comments', () => {
  it('keeps matches of one rule in different comments apart, though their code normalizes to nothing', async () => {
    const texts = { 'src/routes.ts': ['', '', '', ''].join('\n') };
    const comment = (line: number, text: string) => {
      const base = result('src/routes.ts', line, { ruleId: 'js-ts.route.guard-commented-out' });
      return { ...base, extra: { ...base.extra, lines: text } };
    };
    const found = await findingsOf(
      [report(comment(1, '// app.put("/a", auth)'), comment(2, '//   app.put("/b",   auth)'))],
      { texts },
    );
    expect(found).toHaveLength(2);
    // The same text with other spacing is the same finding.
    const same = await findingsOf(
      [report(comment(1, '// app.put("/a", auth)'), comment(2, '//  app.put("/a",  auth)'))],
      { texts },
    );
    expect(same).toHaveLength(1);
  });
});

describe('FR-TAINT-01: Opengrep matches become code findings (Tier 3)', () => {
  it('reports a taint match at its sink, with its source, score, and the rule set', async () => {
    const [finding, ...rest] = await findingsOf([
      report(result('src/proxy.ts', 2, { sourceLine: 2 })),
    ]);
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({
      kind: 'taint',
      language: 'js-ts',
      coverageTier: 3,
      title: 'Outgoing request to a URL from request input',
      cwe: ['CWE-918'],
      location: { file: 'src/proxy.ts', startLine: 2, endLine: 2 },
      path: [
        { role: 'source', location: { file: 'src/proxy.ts', startLine: 2 } },
        { role: 'sink', location: { file: 'src/proxy.ts', startLine: 2 } },
      ],
      evidence: [
        {
          analyzer: 'opengrep@1.30.2',
          ruleId: 'js-ts.ssrf.request-to-outbound-url',
          data: { ruleset: RULESET },
        },
      ],
      // CWE-918 default 7.7, reachability unknown (-10).
      scores: { reachability: 'unknown', exposure: 'unknown', risk: 67 },
      tier: 'warn',
      status: 'baseline',
      introducedBy: 'base',
    });
    expect(finding?.id).toBe(`taint-${finding?.fingerprint.slice(0, 16) ?? ''}`);
    expect(validateFinding(finding).ok).toBe(true);
  });

  it('reports a pattern match without a source, at tier 3 when no adapter owns the file', async () => {
    const [finding] = await findingsOf([
      report(
        result('src/users.ts', 3, {
          ruleId: 'js-ts.sql-injection.string-built-query',
          cwe: ['CWE-89'],
        }),
      ),
    ]);
    expect(finding?.path).toBeUndefined();
    expect(finding?.language).toBeUndefined();
    expect(finding?.coverageTier).toBe(3);
    // CWE-89 default 8.8, reachability unknown (-10).
    expect(finding?.scores.risk).toBe(78);
  });

  it('keeps its fingerprint when lines are added above it (no line numbers)', async () => {
    const [before] = await findingsOf([report(result('src/proxy.ts', 2, { sourceLine: 2 }))]);
    const [after] = await findingsOf([report(result('src/proxy.ts', 4, { sourceLine: 4 }))], {
      texts: { 'src/proxy.ts': `// a comment pushes the code down\n\n${PROXY}` },
    });
    expect(after?.location.startLine).toBe(4);
    expect(after?.fingerprint).toBe(before?.fingerprint);
  });

  it('changes its fingerprint when the matched code changes, or moves to another file', async () => {
    const [before] = await findingsOf([report(result('src/proxy.ts', 2, { sourceLine: 2 }))]);
    const [edited] = await findingsOf([report(result('src/proxy.ts', 2, { sourceLine: 2 }))], {
      texts: { 'src/proxy.ts': PROXY.replace('req.query.url', 'req.query.target') },
    });
    // The file stands in for the sink's symbol until Tier 1 resolves symbols.
    const [moved] = await findingsOf([report(result('src/other.ts', 2, { sourceLine: 2 }))], {
      texts: { 'src/other.ts': PROXY },
    });
    expect(new Set([before?.fingerprint, edited?.fingerprint, moved?.fingerprint]).size).toBe(3);
  });

  it('reports the same code matched twice in a file once, with the other place', async () => {
    const sql = { ruleId: 'js-ts.sql-injection.string-built-query', cwe: ['CWE-89'] };
    const findings = await findingsOf([
      report(result('src/users.ts', 2, sql), result('src/users.ts', 1, sql)),
      report(result('src/users.ts', 3, sql)),
    ]);
    expect(findings).toHaveLength(2);
    const twice = findings.find((f) => f.location.startLine === 1);
    expect(twice?.evidence[0].data).toMatchObject({ otherLocations: ['src/users.ts:2'] });
  });

  it('reports the same finding whatever the order of matches that share its fingerprint', async () => {
    // Two sources on lines with the same code reach one sink: one fingerprint, two traces.
    const texts = {
      'src/twice.ts': [
        'const u = req.query.url;',
        'const u = req.query.url;',
        'fetch(u);',
        '',
      ].join('\n'),
    };
    const first = result('src/twice.ts', 3, { sourceLine: 1 });
    const second = result('src/twice.ts', 3, { sourceLine: 2 });
    const forward = await findingsOf([report(first, second)], { texts });
    const backward = await findingsOf([report(second, first)], { texts });
    expect(forward).toHaveLength(1);
    expect(backward).toEqual(forward);
    expect(forward[0]?.path?.[0]?.location.startLine).toBe(1);
  });

  it('drops matches outside the files in scope or outside the scanned folder', async () => {
    const outside = { ...result('src/proxy.ts', 2), path: path.resolve('/etc/passwd') };
    const escaping = { ...result('src/proxy.ts', 2), path: path.join(VIEW, '..', 'x.ts') };
    const relative = { ...result('src/proxy.ts', 2), path: 'src/proxy.ts' };
    expect(
      await findingsOf([report(result('src/proxy.ts', 2), outside, escaping, relative)], {
        files: ['a.ts'],
      }),
    ).toEqual([]);
  });

  it('maps a renamed copy (an .mts file scanned as .mts.ts) back to its file', async () => {
    const [finding] = await findingsOf([report(result('src/proxy.mts.ts', 2, { sourceLine: 2 }))], {
      texts: { 'src/proxy.mts': PROXY },
      renamed: new Map([['src/proxy.mts.ts', 'src/proxy.mts']]),
    });
    expect(finding?.location.file).toBe('src/proxy.mts');
    expect(finding?.path?.[0]?.location.file).toBe('src/proxy.mts');
  });

  it('reports a rule marked kind iac as an infrastructure finding, without a source', async () => {
    const tf = 'resource "aws_s3_bucket_acl" "x" {\n  acl = "public-read"\n}\n';
    const iac = { ...result('infra/main.tf', 2, { ruleId: 'terraform.aws.public-bucket-acl' }) };
    iac.extra = {
      ...iac.extra,
      metadata: { title: 'S3 bucket readable by anyone', cwe: ['CWE-284'], kind: 'iac' },
    } as typeof iac.extra;
    const [finding] = await findingsOf([report(iac)], { texts: { 'infra/main.tf': tf } });
    expect(finding).toMatchObject({
      kind: 'iac',
      location: { file: 'infra/main.tf', startLine: 2 },
    });
    expect(finding?.id).toMatch(/^iac-[0-9a-f]{16}$/);
    expect(validateFinding(finding).ok).toBe(true);
  });

  it('reports a rule marked kind bug as an advisory bug finding: low risk, info, no source', async () => {
    const ts = ['if (value === NaN) {', '  return 0;', '}', ''].join('\n');
    const bug = { ...result('src/proxy.ts', 1, { ruleId: 'js-ts.bug.nan-comparison' }) };
    bug.extra = {
      ...bug.extra,
      metadata: { title: 'Comparison with NaN', cwe: ['CWE-697'], kind: 'bug' },
    } as typeof bug.extra;
    const [finding] = await findingsOf([report(bug)], { texts: { 'src/proxy.ts': ts } });
    expect(finding).toMatchObject({
      kind: 'bug',
      title: 'Comparison with NaN',
      cwe: ['CWE-697'],
      tier: 'info',
      location: { file: 'src/proxy.ts', startLine: 1 },
      scores: { risk: 40, reachability: 'unknown', inputs: { severitySource: 'bug' } },
    });
    expect(finding?.id).toMatch(/^bug-[0-9a-f]{16}$/);
    expect(finding?.path).toBeUndefined();
    expect(validateFinding(finding).ok).toBe(true);
  });

  it("keeps a bug finding's fingerprint when lines are added above it", async () => {
    const bug = (line: number) => {
      const one = { ...result('src/proxy.ts', line, { ruleId: 'js-ts.bug.nan-comparison' }) };
      one.extra = {
        ...one.extra,
        metadata: { title: 'Comparison with NaN', cwe: ['CWE-697'], kind: 'bug' },
      } as typeof one.extra;
      return report(one);
    };
    const code = 'if (value === NaN) {}';
    const [before] = await findingsOf([bug(1)], { texts: { 'src/proxy.ts': `${code}\n` } });
    const [after] = await findingsOf([bug(3)], {
      texts: { 'src/proxy.ts': ['const a = 1;', 'const b = 2;', code, ''].join('\n') },
    });
    expect(after?.fingerprint).toBe(before?.fingerprint);
  });

  it("records the rule's own explanation, and still none of the code Opengrep quotes", async () => {
    const [finding] = await findingsOf([report(result('src/proxy.ts', 2))]);
    expect(finding?.evidence[0].data).toMatchObject({
      message: 'An outgoing request URL comes from request input.',
    });
    expect(JSON.stringify(finding)).not.toContain(QUOTED);
  });

  it('scores a weakness without a CWE default as medium', async () => {
    const [finding] = await findingsOf([report(result('src/proxy.ts', 2, { cwe: ['CWE-1'] }))]);
    expect(finding?.scores).toMatchObject({ risk: 40, inputs: { severitySource: 'default' } });
  });

  it('gives the same findings, in fingerprint order, whatever the order of the results', async () => {
    const results = [
      result('src/proxy.ts', 2, { sourceLine: 2 }),
      result('src/users.ts', 3, { ruleId: 'js-ts.sql-injection.string-built-query' }),
    ];
    const forward = await findingsOf([report(...results)]);
    expect(await findingsOf([report(...results.toReversed())])).toEqual(forward);
    expect(forward.map((f) => f.fingerprint)).toEqual(forward.map((f) => f.fingerprint).toSorted());
  });

  it('never copies the code Opengrep quotes into a finding', async () => {
    const findings = await findingsOf([report(result('src/proxy.ts', 2, { sourceLine: 2 }))]);
    expect(JSON.stringify(findings)).not.toContain(QUOTED);
  });

  it('rejects a report that breaks its schema (TAINT_OUTPUT_INVALID)', async () => {
    const invalid = expect.toSatisfy((error: unknown) =>
      isKawalError(error, 'TAINT_OUTPUT_INVALID'),
    ) as Error;
    for (const broken of [
      { results: 'none', errors: [] },
      report({ ...result('src/proxy.ts', 2), check_id: 'Not A Kawal Id!' }),
      report(result('src/proxy.ts', 2, { cwe: ['89'] })),
    ]) {
      await expect(findingsOf([broken])).rejects.toThrow(invalid);
    }
  });
});
