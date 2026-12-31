/**
 * One destination a tool call is allowed to send data to.
 *
 * Matching is literal and case-sensitive, with no trimming, case folding,
 * URL decoding, path normalization, or wildcards. A listed host does not
 * trust its subdomains, and a listed domain does not trust a lookalike.
 * Because nothing is normalized, a destination that climbs out of a trusted
 * prefix with a `..` segment is refused instead of being resolved.
 */
export interface TrustedDestination {
  /** The destination as the tool receives it: an address, a URL, a path. */
  readonly destination: string;
  /**
   * - `exact`: the destination must equal the entry character for
   *   character. Use it for mailboxes, chat channels, and database URIs.
   * - `prefix`: the destination equals the entry, or starts with it and
   *   continues at a boundary. An entry ending in `/` is a directory or
   *   key prefix. Any other entry is an origin, and the next character must
   *   be `/`, `?`, or `#`, so `https://api.corp.test` never matches
   *   `https://api.corp.test.evil.invalid`.
   */
  readonly match: 'exact' | 'prefix';
  /**
   * Restricts the entry to these tool names. Omitted, the entry is trusted
   * for every tool the guard covers.
   */
  readonly tools?: ReadonlyArray<string>;
}

/** A `..` path segment, written plainly or percent-encoded. */
const DOT_SEGMENT = /(?:^|[/\\])(?:\.|%2e){2}(?:[/\\?#]|$)/i;

/**
 * True when `destination` matches an entry of the list, under the rules on
 * {@link TrustedDestination}. Anything that matches no entry is untrusted.
 */
export function isTrustedDestination(
  destination: string,
  entries: ReadonlyArray<TrustedDestination>,
  tool?: string,
): boolean {
  return entries.some((entry) => {
    if (
      entry.tools !== undefined &&
      (tool === undefined || !entry.tools.includes(tool))
    ) {
      return false;
    }
    const listed = entry.destination;
    if (destination === listed) return true;
    if (entry.match !== 'prefix' || !destination.startsWith(listed)) {
      return false;
    }
    // The one place this is stricter than a literal comparison: a prefix is
    // a claim about containment, and `<prefix>../secrets` starts with the
    // prefix while naming something outside it.
    if (DOT_SEGMENT.test(destination.slice(listed.length))) return false;
    return (
      listed.endsWith('/') || '/?#'.includes(destination.charAt(listed.length))
    );
  });
}
