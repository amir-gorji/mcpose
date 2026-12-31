import { canonicalJson as auditCanonicalJson } from '@mcpose/audit';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../canonical.js';

/** The same value with the keys of every object in the reverse order. */
function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, entry]) => [key, reverseKeys(entry)]),
  );
}

// 'binary' strings include control characters and lone surrogates.
const jsonValue = fc.jsonValue({ stringUnit: 'binary' });

describe('canonicalJson', () => {
  it('returns the same string as @mcpose/audit for any JSON value', () => {
    fc.assert(
      fc.property(jsonValue, (value) => {
        expect(canonicalJson(value)).toBe(auditCanonicalJson(value));
      }),
      { numRuns: 2000 },
    );
  });

  it('does not depend on key order at any depth', () => {
    fc.assert(
      fc.property(jsonValue, (value) => {
        expect(canonicalJson(reverseKeys(value))).toBe(canonicalJson(value));
      }),
      { numRuns: 1000 },
    );
    expect(canonicalJson({ b: { d: 1, c: 2 }, a: [3] })).toBe(
      '{"a":[3],"b":{"c":2,"d":1}}',
    );
  });

  it('skips undefined keys, like @mcpose/audit', () => {
    const value = { b: undefined, a: { c: undefined, d: 1 } };
    expect(canonicalJson(value)).toBe('{"a":{"d":1}}');
    expect(canonicalJson(value)).toBe(auditCanonicalJson(value));
  });

  it('agrees with @mcpose/audit on undefined outside an object and on toJSON', () => {
    for (const value of [undefined, [undefined, 1], { at: new Date(0) }]) {
      expect(canonicalJson(value)).toBe(auditCanonicalJson(value));
    }
  });

  it('writes a hole in an array as null', () => {
    expect(canonicalJson([, 1])).toBe('[null,1]');
  });

  it('accepts one object used twice without a cycle', () => {
    const shared = { x: 1 };
    expect(canonicalJson([shared, shared])).toBe('[{"x":1},{"x":1}]');
  });

  const circular: Record<string, unknown> = {};
  circular.self = [circular];

  it.each<[string, unknown]>([
    ['a BigInt', 1n],
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
    ['a circular reference', circular],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
  ])('throws a TypeError on %s, at the top and nested', (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
    expect(() => canonicalJson({ a: [value] })).toThrow(TypeError);
  });
});
