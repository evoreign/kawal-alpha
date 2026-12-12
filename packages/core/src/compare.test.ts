import { describe, expect, it } from 'vitest';

import { byStringKey, compareNumbers, compareStrings } from './compare.ts';

describe('NFR-01: ordering does not depend on the machine locale', () => {
  it('orders strings by UTF-16 code unit (uppercase before lowercase, accents last)', () => {
    expect(['b', 'é', 'B', 'a', 'A'].sort(compareStrings)).toEqual(['A', 'B', 'a', 'b', 'é']);
  });

  it('orders numbers ascending and rejects NaN', () => {
    expect([10, 2, -1].sort(compareNumbers)).toEqual([-1, 2, 10]);
    expect(() => compareNumbers(Number.NaN, 1)).toThrow(RangeError);
  });

  it('treats equal infinities as equal and orders them at the ends', () => {
    const inf = Number.POSITIVE_INFINITY;
    expect(compareNumbers(inf, inf)).toBe(0);
    expect(compareNumbers(-inf, -inf)).toBe(0);
    expect([inf, 0, -inf].sort(compareNumbers)).toEqual([-inf, 0, inf]);
  });

  it('orders objects by a string key', () => {
    const items = [{ id: 'b' }, { id: 'a' }];
    expect(items.toSorted(byStringKey((item) => item.id))).toEqual([{ id: 'a' }, { id: 'b' }]);
  });
});
