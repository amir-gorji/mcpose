/** Validation of the options that take a list of tool names or resource URIs. */

const LABEL = { tool: 'tool name', resource: 'resource URI' } as const;

/**
 * Checks a list of names and copies it. What is refused here cannot do what
 * its author meant, and used without a check it fails without a word: a bare
 * string iterates as its characters, and a blank entry matches nothing.
 *
 * @param consequence - What a value that is not a list would lead to.
 */
export function toNameSet(
  option: string,
  names: unknown,
  kind: keyof typeof LABEL,
  consequence: string,
): ReadonlySet<string> {
  if (!Array.isArray(names)) {
    throw new Error(
      `mcpose: ${option} must be an array of ${LABEL[kind]}s, got ${JSON.stringify(names)}, so ${consequence}`,
    );
  }
  for (const name of names as ReadonlyArray<unknown>) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error(
        `mcpose: ${option} contains ${JSON.stringify(name)}, which would match no ${kind} — every entry must be a non-empty ${LABEL[kind]}`,
      );
    }
  }
  return new Set(names as ReadonlyArray<string>);
}

/**
 * {@link toNameSet} for a list that may be left out, where no list means no
 * entries. The declared type is an array, but `null` and a `Set` have always
 * worked for untyped callers and mean what they say, so they are accepted.
 */
export function toOptionalNameSet(
  ...[option, names, kind, consequence]: Parameters<typeof toNameSet>
): ReadonlySet<string> {
  return toNameSet(
    option,
    names instanceof Set ? [...(names as Set<unknown>)] : (names ?? []),
    kind,
    consequence,
  );
}
