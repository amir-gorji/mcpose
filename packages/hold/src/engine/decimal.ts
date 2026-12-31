const PLAIN = /^(0|[1-9]\d*)(?:\.(\d+))?$/;

/**
 * A JSON number or a decimal string as a whole number of its smallest parts,
 * so that sums are exact: "1.5" with two decimals is 150.
 *
 * Returns undefined for whatever is not one plain, exact number of zero or
 * more. Nothing is rounded or trimmed: a value that one reader has to repair,
 * another one can read as a different value.
 */
export function parseDecimal(
  value: unknown,
  decimals: number,
): bigint | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  // Above this the parser may have changed the number already.
  if (typeof value === 'number' && value > Number.MAX_SAFE_INTEGER) {
    return undefined;
  }
  const [, whole, fraction = ''] = PLAIN.exec(String(value)) ?? [];
  if (whole === undefined || fraction.length > decimals) return undefined;
  return BigInt(whole + fraction.padEnd(decimals, '0'));
}
