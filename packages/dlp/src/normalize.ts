/**
 * Folding: the detectors run on a normalized copy of the text, and every
 * finding is mapped back to the original, so an obfuscated value is redacted
 * where it actually sits.
 *
 * Three evasions are undone here, each of which leaves a value readable to a
 * person or a model while hiding it from a plain pattern:
 *
 * 1. invisible characters spliced into a value (zero-width space, soft
 *    hyphen, bidi controls),
 * 2. homoglyphs, where a Cyrillic or Greek letter stands in for the Latin
 *    one it is drawn like,
 * 3. compatibility forms: fullwidth letters and digits, non-breaking spaces
 *    and hyphens.
 */

/** A folded text plus the original index of each folded UTF-16 unit. */
export interface Folded {
  readonly text: string;
  /**
   * `map[i]` is the index in the original text of folded unit `i`. It has
   * one extra trailing entry, the original length, so an exclusive end maps
   * without a bounds check.
   */
  readonly map: ReadonlyArray<number>;
  /** False when folding changed nothing, so `map` is the identity. */
  readonly changed: boolean;
}

// Cyrillic and Greek letters that render like a Latin one. Not the full
// Unicode confusables table: these are the ones that survive in a monospace
// or sans-serif font well enough to pass a human reading an address or a key.
const HOMOGLYPHS: Readonly<Record<string, string>> = {
  а: 'a',
  е: 'e',
  о: 'o',
  р: 'p',
  с: 'c',
  х: 'x',
  у: 'y',
  і: 'i',
  ј: 'j',
  ѕ: 's',
  һ: 'h',
  ԁ: 'd',
  ԛ: 'q',
  ԝ: 'w',
  ӏ: 'l',
  А: 'A',
  В: 'B',
  Е: 'E',
  К: 'K',
  М: 'M',
  Н: 'H',
  О: 'O',
  Р: 'P',
  С: 'C',
  Т: 'T',
  Х: 'X',
  У: 'Y',
  І: 'I',
  Ј: 'J',
  Ѕ: 'S',
  α: 'a',
  ο: 'o',
  ν: 'v',
  ρ: 'p',
  ι: 'i',
  κ: 'k',
  Α: 'A',
  Β: 'B',
  Ε: 'E',
  Ζ: 'Z',
  Η: 'H',
  Ι: 'I',
  Κ: 'K',
  Μ: 'M',
  Ν: 'N',
  Ο: 'O',
  Ρ: 'P',
  Τ: 'T',
  Υ: 'Y',
  Χ: 'X',
};

/** True for a character that renders as nothing. */
function isInvisible(code: number): boolean {
  return (
    code === 0x00ad ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    code === 0xfeff
  );
}

/** The folded form of one UTF-16 unit, or the unit itself. */
function foldUnit(ch: string, code: number): string {
  // Fullwidth ASCII block: a fixed offset from the ASCII it mirrors.
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCharCode(code - 0xfee0);
  }
  // Every Unicode space separator: no-break, en and em widths, thin, hair,
  // narrow no-break, medium mathematical, ideographic.
  if (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  ) {
    return ' ';
  }
  // Hyphen, non-breaking hyphen, figure dash, en dash, minus sign.
  if (
    code === 0x2010 ||
    code === 0x2011 ||
    code === 0x2012 ||
    code === 0x2013 ||
    code === 0x2212
  ) {
    return '-';
  }
  return HOMOGLYPHS[ch] ?? ch;
}

/**
 * Folds `text` for detection.
 *
 * Every kept unit folds to exactly one unit, so the map stays one entry per
 * folded unit and a folded span converts back with two lookups.
 */
export function fold(text: string): Folded {
  let out = '';
  const map: number[] = [];
  let changed = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // ASCII is the common case and never folds.
    if (code < 0x80) {
      out += text[i];
      map.push(i);
      continue;
    }
    if (isInvisible(code)) {
      changed = true;
      continue;
    }
    const ch = text[i] as string;
    const folded = foldUnit(ch, code);
    if (folded !== ch) changed = true;
    out += folded;
    map.push(i);
  }
  map.push(text.length);
  return { text: out, map, changed };
}
