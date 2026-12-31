/** The keys that a JSON pointer (RFC 6901) names, or undefined if malformed. */
export function parsePointer(pointer: string): string[] | undefined {
  if (!/^(?:\/(?:[^~/]|~[01])*)+$/u.test(pointer)) return undefined;
  return pointer
    .slice(1)
    .split('/')
    .map((key) => key.replaceAll('~1', '/').replaceAll('~0', '~'));
}

/** The JSON pointer to a place, given the keys that lead to it. */
export function formatPointer(keys: readonly (string | number)[]): string {
  return keys
    .map((key) => `/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`)
    .join('');
}

/** What a pointer leads to in a JSON value, or undefined for nothing. */
export function resolvePointer(value: unknown, pointer: string): unknown {
  const keys = parsePointer(pointer);
  if (keys === undefined) return undefined;
  let at = value;
  for (const key of keys) {
    if (typeof at !== 'object' || at === null) return undefined;
    // `length` is an own property of a list, and "01" is not an index.
    if (Array.isArray(at) && !/^(?:0|[1-9]\d*)$/.test(key)) return undefined;
    if (!Object.hasOwn(at, key)) return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}
