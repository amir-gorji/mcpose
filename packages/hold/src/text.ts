/**
 * JSON text in printable ASCII. Every other character, line breaks included,
 * becomes a `\u` escape, so the text stays on one line, cannot steer a
 * terminal, and still parses to the same value.
 *
 * `keep` matches single characters that stay as they are.
 */
export function asciiJson(json: string, keep?: RegExp): string {
  // The second branch skips over escapes that are ASCII already.
  return json.replace(
    /\\([bfnrt])|\\.|[^\x20-\x7e]/g,
    (match, short: string | undefined) =>
      short !== undefined
        ? unicodeEscape(JSON.parse(`"${match}"`) as string)
        : match.length === 1 && !keep?.test(match)
          ? unicodeEscape(match)
          : match,
  );
}

/**
 * The letters of Latin-1 Supplement and Latin Extended-A. Left out are the two
 * signs among them, and four letters that are easily taken for another: the
 * dotless i, the kra, the n after an apostrophe and the long s.
 */
const LATIN_LETTER =
  /^[\u{c0}-\u{d6}\u{d8}-\u{f6}\u{f8}-\u{130}\u{132}-\u{137}\u{139}-\u{148}\u{14a}-\u{17e}]$/u;

/**
 * Like `asciiJson`, with common Latin letters as they are, so that a name can
 * be read. A string that is not in normalization form C is escaped in full,
 * because it could look the same as another one that is.
 */
export function latinJson(json: string): string {
  return json.replace(/"[^"\\]*(?:\\.[^"\\]*)*"/g, (literal) => {
    const text = JSON.parse(literal) as string;
    return asciiJson(
      literal,
      text === text.normalize('NFC') ? LATIN_LETTER : undefined,
    );
  });
}

/**
 * Text for a terminal, whoever wrote it. Lines stay lines, and every other
 * character that is not printable ASCII or a common Latin letter becomes a
 * `\u` escape. It changes nothing in a summary that this package rendered.
 */
export function terminalSafe(text: string): string {
  return text.replace(/[^\n\x20-\x7e]/g, (unit) =>
    LATIN_LETTER.test(unit) ? unit : unicodeEscape(unit),
  );
}

/** A string as one JSON literal in printable ASCII. */
export function quote(text: string): string {
  return asciiJson(JSON.stringify(text));
}

function unicodeEscape(unit: string): string {
  return `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`;
}
