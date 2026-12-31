import fc from 'fast-check';
import { expect, it } from 'vitest';
import { parseDecimal } from '../engine/decimal.js';

it.each<[string, unknown]>([
  ['a missing value', undefined],
  ['null', null],
  ['a flag', true],
  ['a list', ['1']],
  ['an object', { value: '1' }],
  ['a negative number', -1],
  ['a negative string', '-1'],
  ['a negative zero as a string', '-0'],
  ['an infinite number', Infinity],
  ['no number', NaN],
  ['the word for it', 'NaN'],
  ['an exponent', '1e2'],
  ['a small number that is written with an exponent', 1e-7],
  ['more decimals than declared', '0.001'],
  ['more decimals that are zeros', '1.000'],
  ['a number with more decimals than declared', 0.001],
  ['a sum that is not exact', 0.1 + 0.2],
  ['a whole number above the safe range', Number.MAX_SAFE_INTEGER + 1],
  ['a far too large number', 1e21],
  ['an empty string', ''],
  ['a plus sign', '+1'],
  ['a leading zero', '01'],
  ['no digit before the point', '.5'],
  ['no digit after the point', '1.'],
  ['a comma', '1,5'],
  ['a separator', '1_000'],
  ['spaces', ' 1'],
  ['a line break', '1\n'],
  ['hexadecimal digits', '0x10'],
  ['digits of another script', String.fromCodePoint(0x661)],
  ['two points', '1.0.0'],
])('refuses %s', (_, value) => {
  expect(parseDecimal(value, 2)).toBeUndefined();
});

it.each<[unknown, number, bigint]>([
  [0, 0, 0n],
  ['0', 2, 0n],
  [7, 2, 700n],
  ['0.05', 2, 5n],
  [0.1, 1, 1n],
  ['12.3', 2, 1230n],
  [Number.MAX_SAFE_INTEGER, 0, 9007199254740991n],
  // A string has no range that is safe or not.
  ['9007199254740993', 0, 9007199254740993n],
  ['1', 18, 10n ** 18n],
])('reads %j with %i decimals as %s', (value, decimals, scaled) => {
  expect(parseDecimal(value, decimals)).toBe(scaled);
});

/** The one way to write a scaled number, made without the code under test. */
function format(scaled: bigint, decimals: number): string {
  const digits = String(scaled).padStart(decimals + 1, '0');
  const point = digits.length - decimals;
  return decimals === 0
    ? digits
    : `${digits.slice(0, point)}.${digits.slice(point)}`;
}

it('gives back the same digits for any decimal', () => {
  fc.assert(
    fc.property(fc.bigInt({ min: 0n }), fc.nat(18), (scaled, decimals) => {
      const text = format(scaled, decimals);
      expect(parseDecimal(text, decimals)).toBe(scaled);
      expect(format(parseDecimal(text, decimals)!, decimals)).toBe(text);
    }),
  );
});

it('reads a number as the digits that are sent for it, or not at all', () => {
  fc.assert(
    fc.property(fc.double({ noNaN: true }), (value) => {
      const sent = JSON.stringify(value);
      const parsed = parseDecimal(value, 18);
      if (parsed !== undefined) expect(parsed).toBe(parseDecimal(sent, 18));
    }),
  );
});
