import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { Finding, ScanResult } from '@kawal/core';

import {
  explanationBody,
  fixedBody,
  inlineBody,
  MAX_INLINE,
  parseReply,
  planReport,
  summaryBody,
} from './comments.ts';

const example = JSON.parse(
  readFileSync(
    path.resolve(
      import.meta.dirname,
      '../../../schemas/examples/scan-result/valid-with-finding.json',
    ),
    'utf8',
  ),
) as ScanResult;
const base = example.findings[0]!;

/** A finding with its own fingerprint, on `file` at `line`. */
const finding = (n: number, file = 'src/app.ts', line = 10, status: Finding['status'] = 'new') =>
  ({
    ...base,
    fingerprint: n.toString(16).padStart(64, '0'),
    status,
    location: { file, startLine: line, endLine: line },
  }) as Finding;

const diff = new Map<string, [number, number][]>([['src/app.ts', [[8, 14]]]]);

describe('FR-PR-06: what a push reports', () => {
  it('comments inline on the diff, on the file outside its hunks, and in the summary for other files', () => {
    const plan = planReport({
      findings: [
        finding(1, 'src/app.ts', 10),
        finding(2, 'src/app.ts', 40),
        finding(3, 'src/other.ts'),
      ],
      previous: new Map(),
      commentable: diff,
    });
    expect(plan.inline.map((e) => [e.comment.path, e.comment.line])).toEqual([
      ['src/app.ts', 10],
      ['src/app.ts', undefined],
    ]);
    expect(plan.summaryOnly.map((f) => f.location.file)).toEqual(['src/other.ts']);
  });

  it('does not comment on findings that were already on the base branch', () => {
    const plan = planReport({
      findings: [finding(1, 'src/app.ts', 10, 'baseline')],
      previous: new Map(),
      commentable: diff,
    });
    expect([plan.inline, plan.summaryOnly]).toEqual([[], []]);
  });

  it('stays quiet on open findings, marks gone ones fixed, and closes ones now on the base branch', () => {
    const reported = { commentId: 9, body: 'b' };
    const plan = planReport({
      findings: [finding(1), finding(3, 'src/app.ts', 10, 'baseline')],
      previous: new Map([
        [finding(1).fingerprint, reported],
        [finding(2).fingerprint, reported],
        [finding(3).fingerprint, reported],
      ]),
      commentable: diff,
    });
    expect(plan.inline).toEqual([]);
    expect(plan.stillOpen).toEqual([finding(1).fingerprint]);
    expect(plan.fixed).toEqual([{ fingerprint: finding(2).fingerprint, reported }]);
    expect(plan.nowBaseline).toEqual([finding(3).fingerprint]);
  });

  it(`FR-APP-06: posts at most ${String(MAX_INLINE)} inline comments per push, most severe first`, () => {
    const many = Array.from({ length: MAX_INLINE + 5 }, (_, i) => ({
      ...finding(i + 1),
      scores: { ...base.scores, risk: i },
    }));
    const plan = planReport({ findings: many, previous: new Map(), commentable: diff });
    expect(plan.inline).toHaveLength(MAX_INLINE);
    expect(plan.summaryOnly).toHaveLength(5);
    expect(plan.summaryOnly.every((f) => f.scores.risk < 5)).toBe(true);
  });
});

describe('comment text', () => {
  it('FR-SEC-02: describes a secret by type and place only', () => {
    const secret = {
      ...finding(1),
      kind: 'secret',
      title: 'Hard-coded secret (generic-api-key)',
      evidence: [{ analyzer: 'gitleaks', ruleId: 'generic-api-key', data: { preview: 'Qx7m…' } }],
    } as Finding;
    const body = inlineBody(secret);
    expect(body).toContain('Hard\\-coded secret \\(generic\\-api\\-key\\)');
    expect(body).not.toContain('Qx7m');
  });

  it('marks a comment fixed, keeping its marker first and its text', () => {
    const body = inlineBody(finding(1));
    const fixed = fixedBody(body, 'abcdef0123456789');
    expect(fixed.split('\n')[0]).toBe(body.split('\n')[0]);
    expect(fixed).toContain('✅ **Fixed in abcdef0.**');
    expect(fixed).toContain(body.split('\n')[1]);
  });

  it('escapes advisory and repository text in the summary', () => {
    const body = summaryBody({
      findings: [{ ...finding(1), title: '[x](https://evil.example) <b>' }],
      blocked: false,
      fixedThisPush: 0,
      headSha: 'a'.repeat(40),
      notInline: [],
    });
    expect(body).not.toMatch(/(?<!\\)\]\(|(?<!\\)<b>/);
  });
});

describe('FR-PR-09: replies in a Kawal thread', () => {
  it.each([
    ['false positive: test data only', 'false positive: test data only'],
    ["Won't fix - internal tool", "won't fix: internal tool"],
    ['wont fix: behind the VPN', "won't fix: behind the VPN"],
    ['used in tests — fixture', 'used in tests: fixture'],
  ])('reads %j as an ignore', (body, reason) => {
    expect(parseReply(body)).toEqual({ kind: 'ignore', reason });
  });

  it.each([['why?'], ['Why is this flagged?'], ['explain']])('reads %j as a question', (body) => {
    expect(parseReply(body)).toEqual({ kind: 'explain' });
  });

  it.each([
    ['thanks, will fix it'],
    ['false positive'],
    ['false positive: ok'],
    ['I think this is a false positive: test data'],
    ['why not just ignore it'],
  ])('leaves %j alone', (body) => {
    expect(parseReply(body)).toBeUndefined();
  });
});

describe('explanations', () => {
  it('explains a dependency finding with its advisories and fix', () => {
    const dep = {
      ...finding(1),
      kind: 'dep_cve',
      advisories: ['CVE-2021-23337', 'GHSA-35jh-r3h4-6jhm'],
      evidence: [
        {
          analyzer: 'sca',
          ruleId: 'CVE-2021-23337',
          data: { package: 'lodash', version: '4.17.15', fixedIn: ['4.17.21'] },
        },
      ],
    } as Finding;
    const text = explanationBody(dep);
    expect(text).toContain('[CVE-2021-23337](https://osv.dev/vulnerability/CVE-2021-23337)');
    expect(text).toContain(String.raw`Upgrade to 4\.17\.21 or later`);
  });

  it('FR-SEC-02: explains a secret without quoting it', () => {
    const secret = {
      ...finding(1),
      kind: 'secret',
      evidence: [{ analyzer: 'gitleaks', ruleId: 'generic-api-key', data: { preview: 'Qx7m…' } }],
    } as Finding;
    const text = explanationBody(secret);
    expect(text).toContain('rotate it');
    expect(text).not.toContain('Qx7m');
  });

  it('explains a code finding by where the data comes from, with weakness links and score terms', () => {
    const text = explanationBody(base);
    expect(text).toContain('reaches line');
    expect(text).toMatch(/Risk [0-9]+ \(/);
  });

  it('says which route reaches the code, and how it is guarded', () => {
    const reached = {
      ...base,
      evidence: [
        ...base.evidence,
        {
          analyzer: 'reachability@0.0.0',
          ruleId: 'reachability.route',
          data: {
            routes: [
              { route: 'GET /users/:id', guards: ['AuthGuard'], chain: ['C.find', 'S.query'] },
            ],
          },
        },
      ],
    } as Finding;
    expect(explanationBody(reached)).toContain(
      String.raw`Reached from GET /users/:id (guarded by AuthGuard) through C\.find → S\.query`,
    );
  });

  it("explains a bug with the rule's own message, escaped, and as advisory", () => {
    // A bug has no source-to-sink path.
    const withoutPath = Object.fromEntries(
      Object.entries(finding(1)).filter(([key]) => key !== 'path'),
    );
    const bug = {
      ...withoutPath,
      kind: 'bug',
      title: 'Comparison with NaN',
      tier: 'info',
      cwe: ['CWE-697'],
      scores: {
        ...base.scores,
        risk: 40,
        terms: [{ name: 'base', points: 40 }],
      },
      evidence: [
        {
          analyzer: 'opengrep',
          ruleId: 'js-ts.bug.nan-comparison',
          data: { message: 'A comparison with NaN is always false. Use Number.isNaN(value).' },
        },
      ],
    } as unknown as Finding;
    const text = explanationBody(bug);
    expect(text).toContain('rule js\\-ts\\.bug\\.nan\\-comparison');
    expect(text).toContain('A comparison with NaN is always false');
    expect(text).toContain('Number\\.isNaN\\(value\\)');
    expect(text).toMatch(/Risk 40 \(info\)/);
  });
});

describe('FR-REACH-02: explaining a reachable dependency', () => {
  it('says which affected function the application calls and how a route reaches it', () => {
    const dep = {
      ...finding(1),
      kind: 'dep_cve',
      advisories: ['CVE-2021-23337'],
      evidence: [
        {
          analyzer: 'sca',
          ruleId: 'CVE-2021-23337',
          data: { package: 'lodash', version: '4.17.15' },
        },
        {
          analyzer: 'reachability',
          ruleId: 'reachability.dependency',
          data: {
            calls: [{ symbol: 'lodash.template', in: 'f', file: 'src/tools.ts', line: 27 }],
            routes: [{ route: 'POST /tools/greeting', guards: [], chain: ['f'] }],
          },
        },
      ],
    } as Finding;
    const text = explanationBody(dep);
    expect(text).toContain(
      String.raw`The application calls the affected function lodash\.template in src/tools\.ts line 27.`,
    );
    expect(text).toContain('Reached from POST /tools/greeting (no guard) through f.');
  });
  it('says how a dependency got in, and that a development-only one is not shipped', () => {
    const dep = {
      id: 'dep-1',
      kind: 'dep_cve',
      advisories: ['GHSA-aaaa-bbbb-cccc'],
      evidence: [
        {
          analyzer: 'sca',
          ruleId: 'CVE-2099-1',
          data: { package: 'ws', version: '8.0.0', scope: 'dev', via: ['webpack', 'ws'] },
        },
      ],
      scores: { risk: 40, inputs: {} },
      tier: 'info',
    } as unknown as Finding;
    const text = explanationBody(dep);
    expect(text).toContain('Pulled in by webpack → ws, as a development dependency.');
    expect(text).toContain('Only development dependencies lead to it');
    const direct = explanationBody({
      ...dep,
      evidence: [{ ...dep.evidence[0], data: { package: 'ws', version: '8.0.0', via: ['ws'] } }],
    } as unknown as Finding);
    expect(direct).not.toContain('Pulled in by');
  });
});

describe('FR-UX-12: suggested changes on inline comments', () => {
  const withFix = (text: string, extra: Partial<Finding> = {}): Finding => ({
    ...finding(1),
    kind: 'bug',
    suggestedFix: text,
    ...extra,
  });

  it('renders a suggestion fence on the finding line, labelled as a check-first change', () => {
    const body = inlineBody(withFix('  x = Number.isNaN(a)'), [], true);
    expect(body).toContain(
      'Suggested change (check it before applying):\n```suggestion\n  x = Number.isNaN(a)\n```',
    );
  });

  it('gives no suggestion when the comment is not on the line, or the finding has none', () => {
    expect(inlineBody(withFix('x = 1'), [], false)).not.toContain('suggestion');
    expect(inlineBody(finding(1), [], true)).not.toContain('suggestion');
    expect(
      inlineBody(withFix('x = 1', { location: { file: 'a', startLine: 4, endLine: 5 } }), [], true),
    ).not.toContain('suggestion');
  });

  it('uses a fence longer than any run of backticks in the text, so it cannot be left', () => {
    for (const text of ['a ``` b', 'a ```` b', '`````` # end', '```suggestion', '````']) {
      const body = inlineBody(withFix(text), [], true);
      const longest = Math.max(...[...text.matchAll(/`+/g)].map((m) => m[0].length));
      const fence = '`'.repeat(Math.max(3, longest + 1));
      expect(body).toContain(`\n${fence}suggestion\n${text}\n${fence}\n`);
      // The only line that is nothing but a fence of that length or more is the closing one.
      const closers = body
        .split('\n')
        .filter((l) => /^`{3,}$/.test(l.trim()) && l.length >= fence.length);
      expect(closers).toEqual([fence]);
    }
  });

  it('refuses secrets, dependency findings, over-long text, and line breaks', () => {
    expect(inlineBody(withFix('x = 1', { kind: 'secret' }), [], true)).not.toContain('suggestion');
    expect(inlineBody(withFix('x = 1', { kind: 'dep_cve' }), [], true)).not.toContain('suggestion');
    expect(inlineBody(withFix('x'.repeat(501)), [], true)).not.toContain('suggestion');
    expect(inlineBody(withFix('a\n```\nb'), [], true)).not.toContain('suggestion');
  });

  it('refuses text that names Kawal, so a fix cannot forge the comment marker', () => {
    expect(inlineBody(withFix('// <!-- kawal:taint -->'), [], true)).not.toContain('suggestion');
    expect(inlineBody(withFix('x = "KAWAL"'), [], true)).not.toContain('suggestion');
  });

  it('planReport adds the suggestion only to a comment on a diff line', () => {
    const plan = planReport({
      findings: [
        { ...withFix('x = 1'), location: { file: 'src/app.ts', startLine: 10, endLine: 10 } },
        {
          ...withFix('x = 1'),
          fingerprint: '2'.padStart(64, '0'),
          location: { file: 'src/app.ts', startLine: 40, endLine: 40 },
        },
      ],
      previous: new Map(),
      commentable: diff,
    });
    const [onDiff, off] = plan.inline;
    expect(onDiff?.comment.body).toContain('```suggestion');
    expect(off?.comment.line).toBeUndefined();
    expect(off?.comment.body).not.toContain('suggestion');
  });
});
