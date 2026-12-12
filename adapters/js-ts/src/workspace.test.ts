import { describe, expect, it } from 'vitest';

import { globMatches } from './workspace.ts';

const matches = (pattern: string, dir: string): boolean =>
  globMatches(pattern.split('/'), dir.split('/'));

describe('FR-REACH-01: workspace globs select the repository’s own packages', () => {
  it('matches `*` within one segment and `**` across any number of them', () => {
    expect(matches('packages/*', 'packages/core')).toBe(true);
    expect(matches('packages/*', 'packages/core/nested')).toBe(false);
    expect(matches('packages/**', 'packages/core/nested')).toBe(true);
    expect(matches('apps/**/svc', 'apps/svc')).toBe(true);
    expect(matches('apps/**/svc', 'apps/a/b/svc')).toBe(true);
    expect(matches('apps/**/svc', 'apps/a/b/other')).toBe(false);
    expect(matches('services/*-api', 'services/orders-api')).toBe(true);
    expect(matches('services/*-api', 'services/orders-web')).toBe(false);
    expect(matches('libs/a.b', 'libs/axb')).toBe(false);
    expect(matches('libs/a.b', 'libs/a.b')).toBe(true);
  });
});

describe('FR-REACH-01: a hostile workspace glob is matched in bounded time', () => {
  it('stays fast with many `**` against a deep folder', () => {
    const pattern = [...Array.from({ length: 30 }, () => '**'), 'z'];
    const deep = Array.from({ length: 24 }, () => 'a');
    const started = performance.now();
    expect(globMatches(pattern, deep)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('stays fast with many `*` in one segment against a long name', () => {
    const started = performance.now();
    expect(matches(`${'a*'.repeat(200)}b`, 'a'.repeat(250))).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('ignores a pattern longer than the bound', () => {
    const long = Array.from({ length: 40 }, () => '*');
    expect(
      globMatches(
        long,
        Array.from({ length: 40 }, () => 'a'),
      ),
    ).toBe(false);
  });
});
