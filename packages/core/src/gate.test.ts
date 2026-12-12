import { describe, expect, it } from 'vitest';

import { applyGate, blocksScan, gateIssues, parseGateExpression } from './gate.ts';
import type { Finding } from './generated/finding.ts';
import { validateConfig } from './schema-validation.ts';

const finding = (
  kind: Finding['kind'],
  extra: { risk?: number; tier?: Finding['tier']; status?: Finding['status'] } & Partial<
    Finding['scores']
  > = {},
): Finding => {
  const { risk = 40, tier = 'info', status = 'baseline', ...scores } = extra;
  return {
    id: `${kind}-0`,
    fingerprint: 'a'.repeat(64),
    kind,
    coverageTier: 3,
    title: 't',
    location: { file: 'a.ts', startLine: 1, endLine: 1 },
    evidence: [{ analyzer: 'x', data: {} }],
    scores: { risk, inputs: {}, ...scores },
    decisions: [],
    tier,
    status,
    introducedBy: 'base',
  };
};

const tiers = (findings: Finding[], gate: { block?: string[]; warn?: string[] }) =>
  applyGate(findings, { version: 1, gate }).map((f) => f.tier);

describe('FR-PRIO-02: gate policy expressions set finding tiers', () => {
  it('raises a finding to block or warn when an expression holds', () => {
    expect(
      tiers([finding('secret'), finding('iac'), finding('taint')], {
        block: ['secret.risk >= 0'],
        warn: ["kind == 'iac'"],
      }),
    ).toEqual(['block', 'warn', 'info']);
  });

  it('applies an expression naming a kind only to findings of that kind', () => {
    // `!secret.new` would hold for every non-secret finding if it applied to them.
    expect(tiers([finding('taint'), finding('secret')], { block: ['!secret.new'] })).toEqual([
      'info',
      'block',
    ]);
  });

  it('gate: a mixed rule applies to each kind through its own term', () => {
    const gate = { block: ["sca.kev || kind == 'secret'"] };
    expect(
      tiers(
        [
          finding('dep_cve', { kev: true }),
          finding('dep_cve', { kev: false }),
          finding('secret'),
          finding('taint'),
        ],
        gate,
      ),
    ).toEqual(['block', 'info', 'block', 'info']);
  });

  it('gate: a kind-scoped term is false for other kinds, also under !', () => {
    expect(
      tiers([finding('dep_cve', { kev: true }), finding('secret'), finding('iac')], {
        block: ["!sca.kev || kind == 'iac'"],
      }),
    ).toEqual(['info', 'info', 'block']);
    expect(
      tiers([finding('dep_cve', { kev: true }), finding('secret')], {
        block: ['sca.kev && secret.new'],
      }),
    ).toEqual(['info', 'info']);
  });

  it('gate: a term about another kind never makes a rule hold, through != and nested !', () => {
    // A secret has no `sca.epss`: `!=` and a negated group about it are no rule for a secret.
    expect(
      tiers(
        [finding('dep_cve', { epss: 0.2 }), finding('dep_cve', { epss: 0.5 }), finding('secret')],
        {
          block: ['sca.epss != 0.5'],
        },
      ),
    ).toEqual(['block', 'info', 'info']);
    expect(
      tiers([finding('dep_cve', { kev: false, epss: 0 }), finding('secret')], {
        block: ['!(sca.kev || sca.epss >= 0.1)'],
      }),
    ).toEqual(['block', 'info']);
    // A deciding side still decides: `&&` with a false side is false, `||` with a true side true.
    expect(
      tiers([finding('secret'), finding('taint')], {
        block: ["(sca.kev && kind == 'secret') || kind == 'taint'"],
      }),
    ).toEqual(['info', 'block']);
  });

  it("evaluates the PRD's example policy", () => {
    const gate = {
      block: [
        "sca.reachable && (sca.kev || sca.epss >= 0.1) && exposure != 'internal'",
        'secret.new',
        'chain.starts_unauthenticated',
      ],
      warn: ["taint.verdict == 'exploitable' || taint.verdict == 'unsure'"],
    };
    expect(
      tiers(
        [
          finding('dep_cve', { reachability: 'reachable', kev: true }),
          finding('dep_cve', { reachability: 'reachable', epss: 0.05 }),
          finding('dep_cve', { reachability: 'reachable', epss: 0.5, exposure: 'internal' }),
          finding('secret', { status: 'new' }),
          finding('secret'),
        ],
        gate,
      ),
    ).toEqual(['block', 'info', 'info', 'block', 'info']);
  });

  it('never lowers a tier set by risk', () => {
    expect(tiers([finding('taint', { risk: 90, tier: 'block' })], { warn: ['risk > 0'] })).toEqual([
      'block',
    ]);
  });

  it('compares only numbers by order, and treats missing values as false', () => {
    expect(tiers([finding('taint')], { block: ["kind > 'a'", 'taint.verdict'] })).toEqual(['info']);
  });
});

describe('FR-CFG-01: a broken gate expression is a config error', () => {
  it.each([
    ['secret.nwe', /unknown name "secret.nwe"/],
    ['riks > 50', /unknown name "riks"/],
    ['risk >', /unexpected end/],
    ['(risk > 50', /missing "\)"/],
    ['risk > 50 50', /unexpected "50"/],
    ['risk = 50', /unexpected character "="/],
    ['process.exit()', /unknown name "process.exit"/],
    [`${'('.repeat(40)}risk${')'.repeat(40)}`, /nested too deeply/],
    ['risk > 1 || '.repeat(60) + 'risk > 1', /longer than 500 characters/],
  ])('rejects %s', (source, message) => {
    const parsed = parseGateExpression(source);
    expect(parsed.ok ? 'parsed' : parsed.error).toMatch(message);
  });

  it('reports each broken expression with its place in the config', () => {
    const config = { version: 1 as const, gate: { block: ['risk >= 80'], warn: ['ok', 'risk'] } };
    expect(gateIssues(config)).toEqual([
      { path: '/gate/warn/0', message: expect.stringMatching(/unknown name "ok"/) as string },
    ]);
    const checked = validateConfig(config);
    expect(checked.ok ? [] : checked.error.map((i) => i.path)).toEqual(['/gate/warn/0']);
  });
});

describe('D3: only what the change introduces blocks', () => {
  it('D3: a new secret blocks and an old secret in a touched file does not', () => {
    const blocking = (status: Finding['status']) =>
      blocksScan(finding('secret', { tier: 'block', status }), true);
    expect(blocking('new')).toBe(true);
    expect(blocking('baseline')).toBe(false);
  });

  it('D3: a full scan fails on any block finding', () => {
    expect(blocksScan(finding('secret', { tier: 'block', status: 'baseline' }), false)).toBe(true);
    expect(blocksScan(finding('secret', { tier: 'warn', status: 'new' }), false)).toBe(false);
  });
});
