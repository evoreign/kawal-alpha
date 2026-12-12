import { describe, expect, it } from 'vitest';

import { toCanonicalJson } from './canonical-json.ts';
import { isKawalError } from './errors.ts';
import { hashCanonical, sha256Hex } from './hash.ts';

describe('NFR-01: canonical JSON is byte-identical regardless of construction order', () => {
  it('sorts object keys by code unit at every depth', () => {
    const value = { b: 1, a: { d: [3, { z: true, y: null }], c: 'x' }, B: 2 };
    expect(toCanonicalJson(value)).toBe('{"B":2,"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}');
  });

  it('gives the same bytes for the same value built in different orders', () => {
    const first = { severity: 'high', kind: 'taint', path: ['a', 'b'] };
    const second = { path: ['a', 'b'], kind: 'taint', severity: 'high' };
    expect(toCanonicalJson(first)).toBe(toCanonicalJson(second));
    expect(hashCanonical(first)).toBe(hashCanonical(second));
  });

  it('keeps array order, which is meaningful', () => {
    expect(toCanonicalJson([2, 1])).not.toBe(toCanonicalJson([1, 2]));
  });

  it('omits undefined properties, so absent and undefined serialize the same', () => {
    expect(toCanonicalJson({ a: 1, b: undefined })).toBe(toCanonicalJson({ a: 1 }));
  });

  it('escapes strings exactly like JSON.stringify', () => {
    expect(toCanonicalJson({ 'k"\n': 'é "' })).toBe(JSON.stringify({ 'k"\n': 'é "' }));
  });

  it('is stable across repeated runs', () => {
    const value = { z: [1, 2, { b: 'x', a: 'y' }], a: false };
    const runs = new Set([1, 2, 3].map(() => toCanonicalJson(value)));
    expect(runs.size).toBe(1);
  });

  it.each([
    ['NaN', { n: Number.NaN }],
    ['Infinity', { n: Number.POSITIVE_INFINITY }],
    ['-0', { n: -0 }],
    ['a Date', { d: new Date(0) as unknown as string }],
    ['a Map', { m: new Map() as unknown as string }],
    ['undefined in an array', [undefined] as unknown as string[]],
  ])('rejects %s with CANONICAL_JSON_INVALID', (_label, value) => {
    expect(() => toCanonicalJson(value)).toThrow(
      expect.toSatisfy((error: unknown) => isKawalError(error, 'CANONICAL_JSON_INVALID')),
    );
  });
});

describe('NFR-01: canonical JSON rejects cycles and sparse arrays', () => {
  const isInvalid = (error: unknown): boolean => isKawalError(error, 'CANONICAL_JSON_INVALID');

  it('rejects an object that contains itself, naming the path', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = { back: cyclic };
    expect(() => toCanonicalJson(cyclic as never)).toThrow(expect.toSatisfy(isInvalid));
    expect(() => toCanonicalJson(cyclic as never)).toThrow('$.self.back');
  });

  it('rejects an array that contains itself', () => {
    const list: unknown[] = [];
    list.push(list);
    expect(() => toCanonicalJson(list as never)).toThrow(expect.toSatisfy(isInvalid));
  });

  it('allows the same object to appear more than once when it is not a cycle', () => {
    const shared = { x: 1 };
    expect(toCanonicalJson({ a: shared, b: [shared, shared] })).toBe(
      '{"a":{"x":1},"b":[{"x":1},{"x":1}]}',
    );
  });

  it('rejects sparse arrays instead of emitting invalid JSON', () => {
    // eslint-disable-next-line no-sparse-arrays -- the sparse array is the point of this test
    const sparse = [1, , 2] as unknown as number[];
    expect(() => toCanonicalJson(sparse)).toThrow(expect.toSatisfy(isInvalid));
    expect(() => toCanonicalJson(sparse)).toThrow('$[1]');
  });
});

describe('NFR-01: hashing', () => {
  it('computes SHA-256 of the UTF-8 bytes', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('é')).not.toBe(sha256Hex('é'));
  });
});
