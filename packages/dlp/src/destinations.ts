/**
 * One destination a tool call is allowed to send data to.
 *
 * Matching is literal and case-sensitive, with no trimming, case folding,
 * or wildcards. A listed host does not trust its subdomains, and a listed
 * domain does not trust a lookalike.
 *
 * Decoding never makes a destination match. It is only used to refuse one:
 * what follows a trusted prefix must hold no raw control character, and no
 * `..` segment in any spelling a parser downstream might undo.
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

/** A `..` path segment, with the path parameter some servers strip. */
const DOT_SEGMENT = /(?:^|[/\\])\.\.(?:[/\\?#;]|$)/;

/**
 * Characters a parser may drop or trim: controls, which the WHATWG URL
 * parser removes, plus spaces and zero-width characters.
 */
const DROPPED = /[\s\p{Cc}\p{Cf}]/gu;
const CONTROL = /\p{Cc}/u;

/**
 * Escapes no valid UTF-8 text contains: overlong forms, which a lax decoder
 * turns into `.` or `/`, and the non-standard `%uXXXX`.
 */
const LAX_ESCAPE = /%(?:c[01]|e0%[89]|f0%8|u[0-9a-f]{4})/i;

const ESCAPE_RUN = /(?:%[0-9a-f]{2})+/gi;

/** Layers of percent-encoding followed before giving up and refusing. */
const MAX_DECODE_ROUNDS = 4;

/**
 * True when `rest`, the part after a trusted prefix, could name something
 * outside the prefix once a tool has parsed it. Fails closed: whatever cannot
 * be decoded to a fixed point counts as an escape.
 */
function escapesPrefix(rest: string): boolean {
  if (CONTROL.test(rest)) return true;
  let text = rest;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
    if (LAX_ESCAPE.test(text)) return true;
    if (DOT_SEGMENT.test(text.normalize('NFKC').replace(DROPPED, ''))) {
      return true;
    }
    const decoded = text.replace(ESCAPE_RUN, (run) =>
      Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'),
    );
    if (decoded === text) return false;
    text = decoded;
  }
  return true;
}

/**
 * How many leading characters of `destination` the list itself spells out, or
 * `undefined` when no entry trusts it. The whole length means the host listed
 * this exact destination.
 */
export function trustedLength(
  destination: string,
  entries: ReadonlyArray<TrustedDestination>,
  tool?: string,
): number | undefined {
  let longest: number | undefined;
  for (const { destination: listed, match, tools } of entries) {
    if (tools !== undefined && (tool === undefined || !tools.includes(tool))) {
      continue;
    }
    if (destination === listed) return listed.length;
    if (match !== 'prefix' || !destination.startsWith(listed)) continue;
    if (
      !listed.endsWith('/') &&
      !'/?#'.includes(destination.charAt(listed.length))
    ) {
      continue;
    }
    // Stricter than a literal comparison: a prefix is a claim about
    // containment, and `<prefix>../secrets` starts with the prefix while
    // naming something outside it.
    if (escapesPrefix(destination.slice(listed.length))) continue;
    longest = Math.max(longest ?? 0, listed.length);
  }
  return longest;
}

/**
 * True when `destination` matches an entry of the list, under the rules on
 * {@link TrustedDestination}. Anything that matches no entry is untrusted.
 */
export function isTrustedDestination(
  destination: string,
  entries: ReadonlyArray<TrustedDestination>,
  tool?: string,
): boolean {
  return trustedLength(destination, entries, tool) !== undefined;
}
