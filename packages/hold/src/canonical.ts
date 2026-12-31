/**
 * Canonical JSON: object keys sorted at every depth, keys with `undefined`
 * values skipped, no whitespace. Every digest in the trail is computed over
 * this form, so only the set of fields matters and not their order.
 *
 * This is a copy of the rule in `@mcpose/audit` (ADR-0004), which this
 * package must not import at run time. A property test keeps the two equal
 * for every JSON value. This copy is stricter in one place: a number that is
 * not finite throws, where the original writes `null`.
 *
 * @throws TypeError on a BigInt, a function, a symbol, a circular reference,
 * and a number that is not finite.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set());
}

function serialize(value: unknown, ancestors: Set<object>): string {
  if (value === null || value === undefined) return 'null';

  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalJson: ${value} has no JSON form`);
      }
      return JSON.stringify(value);
    case 'bigint':
    case 'function':
    case 'symbol':
      throw new TypeError(`canonicalJson: ${typeof value} has no JSON form`);
  }

  if (ancestors.has(value)) {
    throw new TypeError('canonicalJson: circular reference');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      // Array.from visits holes, which map() would skip.
      const items = Array.from(value, (item) => serialize(item, ancestors));
      return `[${items.join(',')}]`;
    }
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
      return serialize((value as { toJSON(): unknown }).toJSON(), ancestors);
    }
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(
        ([key, entry]) =>
          `${JSON.stringify(key)}:${serialize(entry, ancestors)}`,
      );
    return `{${entries.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}
