import { describe, expect, it } from 'vitest';

import type { Provider } from '@kawal/core';

import { claimedTier, isProtocolCompatible, PROTOCOL_VERSION } from './adapter.ts';

describe('FR-LANG-04: the coverage tier follows from the declared providers', () => {
  const tier = (...providers: Provider[]): number => claimedTier({ providers });

  it.each<[number, Provider[]]>([
    [3, ['normalizer']],
    [3, ['normalizer', 'dependencies', 'callGraph']],
    [2, ['normalizer', 'dependencies', 'callGraph', 'vulnSymbols']],
    [2, ['normalizer', 'dependencies', 'callGraph', 'vulnSymbols', 'semantics', 'frameworks']],
    [
      1,
      [
        'normalizer',
        'dependencies',
        'callGraph',
        'vulnSymbols',
        'semantics',
        'frameworks',
        'taint',
      ],
    ],
  ])('claims tier %i for %j', (expected, providers) => {
    expect(tier(...providers)).toBe(expected);
  });
});

describe('FR-LANG-06: protocol versions are compatible when MAJOR matches', () => {
  it.each<[string, string, boolean]>([
    [PROTOCOL_VERSION, PROTOCOL_VERSION, true],
    ['1.0', '1.7', true],
    ['1.0', '2.0', false],
    ['1', '1.0', false],
    ['01.0', '1.0', false],
  ])('%s with %s: %s', (a, b, expected) => {
    expect(isProtocolCompatible(a, b)).toBe(expected);
  });
});
