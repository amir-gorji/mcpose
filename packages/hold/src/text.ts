/**
 * JSON text in printable ASCII. Every other character, line breaks included,
 * becomes a `\u` escape, so the text stays on one line, cannot steer a
 * terminal, and still parses to the same value.
 */
export function asciiJson(json: string): string {
  // The second branch skips over escapes that are ASCII already.
  return json.replace(
    /\\([bfnrt])|\\.|[^\x20-\x7e]/g,
    (match, short: string | undefined) =>
      short !== undefined
        ? unicodeEscape(JSON.parse(`"${match}"`) as string)
        : match.length === 1
          ? unicodeEscape(match)
          : match,
  );
}

/** A string as one JSON literal in printable ASCII. */
export function quote(text: string): string {
  return asciiJson(JSON.stringify(text));
}

function unicodeEscape(unit: string): string {
  return `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`;
}
