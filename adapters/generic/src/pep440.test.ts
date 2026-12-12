import { describe, expect, it } from 'vitest';

import { comparePep440, normalizePypiName } from './pep440.ts';

// The reference ordering from PEP 440's "Summary of permitted suffixes and relative ordering".
const ORDERED = [
  '1.0.dev456',
  '1.0a1',
  '1.0a2.dev456',
  '1.0a12.dev456',
  '1.0a12',
  '1.0b1.dev456',
  '1.0b2',
  '1.0b2.post345.dev456',
  '1.0b2.post345',
  '1.0rc1.dev456',
  '1.0rc1',
  '1.0',
  '1.0+abc.5',
  '1.0+abc.7',
  '1.0+5',
  '1.0.post456.dev34',
  '1.0.post456',
  '1.0.15',
  '1.1.dev1',
];

describe('FR-SCA-02: PEP 440 version order (PyPI)', () => {
  it('sorts the PEP 440 reference list exactly', () => {
    const shuffled = [...ORDERED].reverse();
    expect(shuffled.toSorted((a, b) => comparePep440(a, b) ?? 0)).toEqual(ORDERED);
  });

  it.each<[string, string, number]>([
    ['1.0', '1.0.0', 0],
    ['1.0', '1', 0],
    ['5.3', '5.3.1', -1],
    ['1.0-1', '1.0.post1', 0],
    ['1.0alpha1', '1.0a1', 0],
    ['1.0-rc.1', '1.0rc1', 0],
    ['1!0.1', '2.0', 1],
    ['V1.0', '1.0', 0],
    ['2.0.0', '10.0.0', -1],
  ])('%s vs %s', (a, b, expected) => {
    expect(comparePep440(a, b)).toBe(expected);
  });

  it.each(['latest', '1.0.x', '', 'banana1'])('cannot order %j', (version) => {
    expect(comparePep440(version, '1.0')).toBeUndefined();
  });
});

describe('FR-SCA-02: PEP 503 package names', () => {
  it.each([
    ['PyYAML', 'pyyaml'],
    ['zope.interface', 'zope-interface'],
    ['Foo__Bar--baz', 'foo-bar-baz'],
  ])('%s → %s', (name, expected) => {
    expect(normalizePypiName(name)).toBe(expected);
  });
});
