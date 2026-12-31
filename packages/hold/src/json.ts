/** A JSON object, and so neither `null` nor a list. */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether lists and objects in a JSON value are nested at most this deep.
 * It walks without recursion, so that hostile nesting cannot exhaust the
 * stack here, or later in code that does recurse.
 */
export function isNestedAtMost(limit: number, value: unknown): boolean {
  const open = [{ value, depth: 1 }];
  for (let at = open.pop(); at !== undefined; at = open.pop()) {
    if (typeof at.value !== 'object' || at.value === null) continue;
    if (at.depth > limit) return false;
    for (const child of Object.values(at.value)) {
      open.push({ value: child as unknown, depth: at.depth + 1 });
    }
  }
  return true;
}
