import { describe, expect, it } from 'vitest';

import { cvss31BaseScore, cweDefaultBase, scoreRisk } from './scoring.ts';

describe('FR-PRIO-01: CVSS v3.1 base scores match the FIRST calculator', () => {
  it.each<[string, number]>([
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 9.8],
    ['CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H', 7.2], // lodash CVE-2021-23337
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', 6.1],
    ['CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N', 5.5],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H', 7.5],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H', 10],
    ['CVSS:3.1/AV:P/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N', 1.6],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N', 0],
    ['CVSS:3.0/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', 9.8],
    ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H/E:P/RL:O', 9.8],
  ])('%s = %s', (vector, expected) => {
    expect(cvss31BaseScore(vector)).toBe(expected);
  });

  it.each([
    'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H',
    'CVSS:3.1/AV:X/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
    'CVSS:3.1/AV:N/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
    'AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
    // Inherited object members must not count as metric values (advisory data is external).
    'CVSS:3.1/AV:constructor/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:__proto__/I:H/A:H',
    'CVSS:3.1/AV:N/AC:toString/PR:N/UI:N/S:U/C:H/I:H/A:H',
    'CVSS:3.1/AV:N/AC:L/PR:N/UI:hasOwnProperty/S:U/C:H/I:H/A:H',
  ])('cannot score %s', (vector) => {
    expect(cvss31BaseScore(vector)).toBeUndefined();
  });
});

describe('FR-PRIO-02: the deterministic risk score and default tiers', () => {
  it('applies the ARCHITECTURE §6 terms and records each', () => {
    expect(scoreRisk({ base: 7.2 })).toEqual({
      risk: 62,
      tier: 'warn',
      terms: { base: 72, exploit: 0, reach: -10, exposure: 0, chain: 0 },
    });
    expect(
      scoreRisk({ base: 9.8, kev: true, reachability: 'reachable', exposure: 'unauthenticated' }),
    ).toMatchObject({ risk: 100, tier: 'block' });
    expect(scoreRisk({ base: 9.8, reachability: 'unreachable' })).toMatchObject({
      risk: 38,
      tier: 'info',
    });
    expect(scoreRisk({ base: 5, epss: 0.2 }).terms.exploit).toBe(15);
    expect(scoreRisk({ base: 5, epss: 0.05 }).terms.exploit).toBe(5);
  });

  it('B8: possibly_reachable scores higher than unknown', () => {
    const risk = (reachability: 'possibly_reachable' | 'unknown') =>
      scoreRisk({ base: 7, reachability }).risk;
    expect(risk('possibly_reachable')).toBeGreaterThan(risk('unknown'));
  });

  it('counts reachability as 0 where it does not apply (e.g. a leaked secret)', () => {
    expect(scoreRisk({ base: 7.5, reachability: 'not_applicable' })).toMatchObject({
      risk: 75,
      tier: 'warn',
      terms: { reach: 0 },
    });
  });

  it('has CWE default severities for findings without a CVSS score', () => {
    expect(cweDefaultBase(['CWE-798'])).toBe(7.5);
    expect(cweDefaultBase(['CWE-1', 'CWE-798'])).toBe(7.5);
    expect(cweDefaultBase(['CWE-1'])).toBeUndefined();
    expect(cweDefaultBase([])).toBeUndefined();
    expect(cweDefaultBase(['CWE-22', 'CWE-89'])).toBe(8.8);
  });

  it.each<[string, string]>([
    ['CWE-89', 'CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H'],
    ['CWE-78', 'CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H'],
    ['CWE-22', 'CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N'],
    ['CWE-918', 'CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:C/C:H/I:N/A:N'],
    ['CWE-502', 'CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H'],
    ['CWE-284', 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N'],
  ])('derives the %s default from its documented CVSS vector', (cwe, vector) => {
    expect(cweDefaultBase([cwe])).toBe(cvss31BaseScore(vector));
  });

  it('clamps to 0..100', () => {
    expect(scoreRisk({ base: 1, reachability: 'unreachable', exposure: 'internal' }).risk).toBe(0);
  });
});
