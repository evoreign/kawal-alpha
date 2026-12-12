import { describe, expect, it } from 'vitest';

import type { PackageAdvisory } from '@kawal/core';
import { isAffected } from './match.ts';
import { compareSemver } from './semver.ts';

const advisory = (partial: Partial<PackageAdvisory>): PackageAdvisory => ({
  id: 'GHSA-test',
  aliases: [],
  summary: '',
  published: '',
  modified: '',
  cwes: [],
  severity: {},
  ranges: [],
  versions: [],
  ...partial,
});

describe('FR-SCA-02: SemVer ordering', () => {
  it.each<[string, string, number]>([
    ['1.0.0', '1.0.0', 0],
    ['1.0.0', '1.0.1', -1],
    ['1.10.0', '1.9.0', 1],
    ['v0.3.5', '0.3.7', -1],
    ['1.0.0-alpha', '1.0.0', -1],
    ['1.0.0-alpha', '1.0.0-alpha.1', -1],
    ['1.0.0-alpha.1', '1.0.0-alpha.beta', -1],
    ['1.0.0-beta.2', '1.0.0-beta.11', -1],
    ['1.0.0-rc.1', '1.0.0', -1],
    ['1.0.0+build.1', '1.0.0', 0],
  ])('%s vs %s', (a, b, expected) => {
    expect(compareSemver(a, b)).toBe(expected);
    expect(compareSemver(b, a)).toBe(-expected || 0);
  });

  it.each(['1.0', 'latest', '01.0.0', ''])('cannot order %j', (version) => {
    expect(compareSemver(version, '1.0.0')).toBeUndefined();
  });
});

describe('FR-SCA-02: OSV range evaluation', () => {
  const lodash = advisory({
    ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }],
  });

  it.each<[string, boolean]>([
    ['4.17.15', true],
    ['4.17.20', true],
    ['4.17.21', false],
    ['5.0.0', false],
    ['0.0.1', true],
  ])('introduced 0, fixed 4.17.21: %s affected = %s', (version, expected) => {
    expect(isAffected(lodash, version, undefined)).toBe(expected);
  });

  it('handles several intervals given in any order', () => {
    const twoIntervals = advisory({
      ranges: [
        {
          type: 'SEMVER',
          events: [
            { fixed: '2.5.0' },
            { introduced: '2.0.0' },
            { fixed: '1.5.0' },
            { introduced: '1.0.0' },
          ],
        },
      ],
    });
    expect(
      ['0.9.0', '1.2.0', '1.7.0', '2.2.0', '2.6.0'].map((v) =>
        isAffected(twoIntervals, v, undefined),
      ),
    ).toEqual([false, true, false, true, false]);
  });

  it('treats last_affected as inclusive', () => {
    const last = advisory({
      ranges: [{ type: 'SEMVER', events: [{ introduced: '1.0.0' }, { last_affected: '1.4.0' }] }],
    });
    expect(['1.4.0', '1.4.1'].map((v) => isAffected(last, v, undefined))).toEqual([true, false]);
  });

  it('reads a version listed with a v prefix (from git tags) as the same version', () => {
    // PYSEC-2015-17 lists v0.10.0 for requests 0.10.0; OSV's own API answers yes for 0.10.0.
    const listed = advisory({ versions: ['v0.10.0', '2.1.0'] });
    expect(isAffected(listed, '0.10.0', undefined)).toBe(true);
    expect(isAffected(listed, 'v0.10.0', undefined)).toBe(true);
    expect(isAffected(listed, '0.10.1', undefined)).toBe(false);
  });

  it('matches a listed version spelled differently but equal under the ecosystem order', () => {
    // PYSEC-2024-230 lists certifi 2015.09.06; PEP 440 reads it as 2015.9.6.
    const numeric = (a: string, b: string) => {
      const [x, y] = [a, b].map((v) => v.split('.').map(Number));
      return Math.sign((x ?? []).reduce((d, n, i) => d || n - (y?.[i] ?? 0), 0));
    };
    const listed = advisory({ versions: ['2015.09.06'] });
    expect(isAffected(listed, '2015.9.6', numeric)).toBe(true);
    expect(isAffected(listed, '2015.9.7', numeric)).toBe(false);
    // Without an order for the ecosystem, only the same string (or the v form) counts.
    expect(isAffected(listed, '2015.9.6', undefined)).toBe(false);
  });

  it('matches listed versions even without a usable range', () => {
    const listed = advisory({
      versions: ['5.3'],
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '5.3.1' }] }],
    });
    expect(isAffected(listed, '5.3', undefined)).toBe(true);
    expect(isAffected(listed, '5.2', undefined)).toBe(false); // No ecosystem order: range skipped.
  });

  it('uses the ecosystem order an adapter provides for ECOSYSTEM ranges', () => {
    const naive = (a: string, b: string) => {
      const [x, y] = [a, b].map((v) => v.split('.').map(Number));
      for (let i = 0; i < 3; i++) {
        const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
        if (d !== 0) {
          return Math.sign(d);
        }
      }
      return 0;
    };
    const pyyaml = advisory({
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '5.3.1' }] }],
    });
    expect(isAffected(pyyaml, '5.3', naive)).toBe(true);
    expect(isAffected(pyyaml, '5.3.1', naive)).toBe(false);
  });

  it('skips a range it cannot order instead of guessing', () => {
    const weird = advisory({ ranges: [{ type: 'SEMVER', events: [{ introduced: 'banana' }] }] });
    expect(isAffected(weird, '1.0.0', undefined)).toBe(false);
  });
});
