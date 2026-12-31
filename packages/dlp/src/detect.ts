import { fold } from './normalize.js';

/**
 * The classes of private data the detectors recognize.
 *
 * - `private_key`: a PEM private key block.
 * - `jwt`: a JSON Web Token.
 * - `api_key`: a credential with a recognizable vendor shape.
 * - `credential`: a value assigned to a secret-bearing name, a bearer
 *   token, or the userinfo of a URL.
 * - `email`, `ip`, `card`, `iban`, `national_id`, `phone`: personal data.
 * - `encoded`: a base64, hex, or percent-encoded token that decodes to
 *   any of the above.
 * - `custom`: a match of a caller-supplied pattern.
 */
export type FindingKind =
  | 'private_key'
  | 'jwt'
  | 'api_key'
  | 'credential'
  | 'email'
  | 'ip'
  | 'card'
  | 'iban'
  | 'national_id'
  | 'phone'
  | 'encoded'
  | 'custom';

/**
 * One detected span, as offsets into the text that was scanned.
 *
 * Deliberately carries no copy of the matched value: a finding is safe to
 * log, count, and attach to an audit record.
 */
export interface Finding {
  readonly kind: FindingKind;
  /** Inclusive start offset, in UTF-16 units. */
  readonly start: number;
  /** Exclusive end offset, in UTF-16 units. */
  readonly end: number;
}

/** Options shared by {@link detect} and the redaction helpers built on it. */
export interface DetectOptions {
  /** Restrict detection to these kinds. Default: every kind. */
  readonly kinds?: ReadonlyArray<FindingKind>;
  /**
   * Extra patterns for data only the host can recognize, such as an internal
   * record id or a document classification marker. Each match is reported
   * as kind `custom`.
   */
  readonly extraPatterns?: ReadonlyArray<RegExp>;
}

interface Span {
  kind: FindingKind;
  start: number;
  end: number;
}

/** Calls `fn` for each match of a global pattern. */
function each(
  re: RegExp,
  text: string,
  fn: (m: RegExpExecArray) => void,
): void {
  re.lastIndex = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    // A zero-width match would never advance.
    if (m[0].length === 0) re.lastIndex++;
    else fn(m);
  }
}

const TOKEN_CHAR = /[A-Za-z0-9_-]/;

/**
 * Widens a span to the whole token around it. A vendor key embedded in a
 * longer identifier is redacted whole, so no prefix or suffix of the secret
 * is left behind.
 */
function expandToken(text: string, start: number, end: number): Span {
  let s = start;
  let e = end;
  while (s > 0 && TOKEN_CHAR.test(text.charAt(s - 1))) s--;
  while (e < text.length && TOKEN_CHAR.test(text.charAt(e))) e++;
  return { kind: 'api_key', start: s, end: e };
}

// ---------------------------------------------------------------------------
// Keys and tokens
// ---------------------------------------------------------------------------

const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;

const JWT = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{2,}(?:\.[A-Za-z0-9_-]*){1,3}/g;

/**
 * Credentials whose shape names their issuer. Each is anchored on a literal
 * prefix, so a match is strong evidence on its own and needs no context.
 */
const VENDOR_KEYS: ReadonlyArray<RegExp> = [
  /(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_]+/g, // Stripe
  /(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}(?![0-9A-Z])/g, // AWS
  /gh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /glpat-[A-Za-z0-9_-]{16,}/g, // GitLab
  /xox[abeprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /AIza[0-9A-Za-z_-]{30,}/g, // Google
  /ya29\.[0-9A-Za-z_-]{20,}/g,
  /sk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{20,}/g, // OpenAI, Anthropic, OpenRouter
  /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
  /npm_[A-Za-z0-9]{30,}/g,
  /hf_[A-Za-z0-9]{30,}/g, // Hugging Face
  /dop_v1_[a-f0-9]{40,}/g, // DigitalOcean
  /shp(?:at|ca|pa|ss)_[a-fA-F0-9]{24,}/g, // Shopify
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g,
];

function findVendorKeys(text: string, out: Span[]): void {
  for (const re of VENDOR_KEYS) {
    each(re, text, (m) => {
      out.push(expandToken(text, m.index, m.index + m[0].length));
    });
  }
}

// ---------------------------------------------------------------------------
// Assigned secrets
// ---------------------------------------------------------------------------

/** Name parts that make any assigned value a secret. */
const STRONG_PARTS = new Set([
  'password',
  'passwd',
  'passphrase',
  'passcode',
  'pwd',
  'secret',
  'credential',
  'credentials',
]);

/** Name parts that make a value a secret only when the value looks like one. */
const WEAK_PARTS = new Set([
  'token',
  'key',
  'apikey',
  'auth',
  'authorization',
  'session',
  'sessionid',
  'cookie',
  'signature',
  'jwt',
]);

/**
 * Name parts that say the value describes a secret instead of being one:
 * `password_policy`, `token_type`, `key_path`, `public_key`.
 */
const DESCRIPTIVE_PARTS = new Set([
  'url',
  'uri',
  'endpoint',
  'path',
  'file',
  'dir',
  'type',
  'format',
  'policy',
  'length',
  'len',
  'count',
  'ttl',
  'expiry',
  'expires',
  'name',
  'header',
  'prefix',
  'algorithm',
  'alg',
  'size',
  'limit',
  'max',
  'min',
  'required',
  'enabled',
  'rotation',
  'version',
  'public',
  'primary',
  'foreign',
  'partition',
  'sort',
  'hint',
]);

/** Splits `AWS_ACCESS_KEY_ID` and `apiKey` alike into lowercase parts. */
function nameParts(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== '');
}

type NameClass = 'strong' | 'weak' | undefined;

function classifyName(name: string): NameClass {
  const parts = nameParts(name);
  if (parts.some((part) => DESCRIPTIVE_PARTS.has(part))) return undefined;
  if (parts.some((part) => STRONG_PARTS.has(part))) return 'strong';
  // A bare `pass` is a test result more often than a password, so it only
  // counts next to another part: db_pass, user_pass.
  if (parts.length > 1 && parts.includes('pass')) return 'strong';
  if (parts.some((part) => WEAK_PARTS.has(part))) return 'weak';
  return undefined;
}

/** A value written where a secret goes, that is not one. */
const PLACEHOLDER =
  /^(?:\*+|x+|\.+|<[^>]*>?|\{\{.*|\$\{.*|\$[A-Za-z_]\w*|%\w+%|\[?redacted.*|null|none|nil|undefined|true|false|yes|no|required|optional|hidden|masked|changeme|string|empty|unset|n\/a|str|int|bool|boolean|float|number|bytes|object|any|char|varchar|text|(?:your|my|insert|replace|enter|put)[_-].*|.*[_-](?:here|placeholder))$/i;

/**
 * Words that follow "password:" in prose. A plain word after a strong name
 * is otherwise taken to be the secret, because real passwords are often
 * exactly that.
 */
const PROSE_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'at',
  'be',
  'by',
  'can',
  'cannot',
  'change',
  'changed',
  'do',
  'does',
  'expired',
  'expires',
  'field',
  'for',
  'from',
  'has',
  'have',
  'if',
  'in',
  'incorrect',
  'invalid',
  'is',
  'it',
  'manager',
  'managers',
  'must',
  'never',
  'not',
  'of',
  'on',
  'or',
  'please',
  'reset',
  'resets',
  'should',
  'that',
  'the',
  'their',
  'this',
  'to',
  'updated',
  'use',
  'was',
  'we',
  'when',
  'will',
  'with',
  'wrong',
  'you',
  'your',
]);

/**
 * True when a value has the texture of a generated secret instead of a word
 * or a number: long enough, and mixing character classes.
 */
function looksSecret(value: string, minLength: number): boolean {
  if (value.length < minLength) return false;
  if (/^\d+(?:[.,]\d+)?$/.test(value)) return false;
  if (/^https?:\/\//i.test(value)) return false;
  const tail = value.slice(1);
  return (
    /\d/.test(value) ||
    /[+/=!@#$%^&*]/.test(value) ||
    (/[a-z]/.test(tail) && /[A-Z]/.test(tail))
  );
}

function isSecretValue(
  value: string,
  cls: 'strong' | 'weak',
  codeLike: boolean,
): boolean {
  // "Password: required." ends a sentence; the full stop is not the value's.
  const word = value.replace(/[.,;:!?]+$/, '');
  if (PLACEHOLDER.test(value) || PLACEHOLDER.test(word)) return false;
  if (cls === 'weak') return looksSecret(value, 8);
  if (value.length < 3) return false;
  if (codeLike || looksSecret(value, 4)) return true;
  return !PROSE_WORDS.has(word.toLowerCase());
}

// name, optionally quoted, then ':' '=' ':=' or '=>', then a quoted or bare value
// on the same line: in YAML a name followed by a line break opens a mapping.
const ASSIGNMENT =
  /(["']?)([A-Za-z][A-Za-z0-9_.-]{1,60})\1\s*(:=|=>|[:=])[^\S\n]*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^\s"'&;,]+))/g;

const BEARER = /\b(?:Bearer|Basic|Token)\s+([A-Za-z0-9._~+/=-]{8,})/g;

// "the password is ...", "new key is ...", "password set to ...".
const SPOKEN_SECRET =
  /\b(password|passphrase|passcode|pwd|secret|token|key)\s+(?:(?:is|was)(?:\s+now)?|(?:set|changed|reset|updated)\s+to)\s*:?\s+["']?([^\s"',]+)/gi;

// The same assignment inside a string that was itself escaped, as JSON
// logged within JSON is: \"password\":\"value\".
const ASSIGNMENT_ESCAPED =
  /\\+["']([A-Za-z][A-Za-z0-9_.-]{1,60})\\+["']\s*[:=]\s*\\+["']([^"'\\\n]+)(?=\\+["'])/g;

const CLI_SECRET =
  /(?:^|\s)--?(?:password|passwd|token|secret|api-?key|access-?key)[ =]["']?([^\s"']+)/gi;

const CLI_USER = /(?:^|\s)(?:-u|--user)\s+["']?([^\s"':]+:[^\s"']+)/g;

// The attached form some clients take, as in mysql -p'secret'. Only the
// quoted form: unquoted, -p is as often a port, a path, or a profile.
const CLI_ATTACHED = /(?:^|\s)-p\s?["']([^"'\s]{4,})(?=["'])/g;
const CLI_ATTACHED_BARE = /(?:^|\s)-p([^\s"'-][^\s"']{5,})/g;

// A .netrc entry: login <user> password <secret>, on one line or several.
const NETRC = /\blogin\s+\S+\s+password\s+(\S+)/g;

// SQL account statements: IDENTIFIED BY '...', PASSWORD '...'.
const SQL_PASSWORD = /\b(?:IDENTIFIED\s+BY|PASSWORD)\s+'([^'\n]{3,})(?=')/gi;

// scheme://user:password@host
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/([^\s:@/]+:[^\s@/]+)@/gi;

function findCredentials(text: string, out: Span[]): Set<number> {
  /** Offsets of an '@' that ends URL userinfo, so it is not read as an email. */
  const userinfoAt = new Set<number>();

  each(URL_CREDENTIALS, text, (m) => {
    const inner = m[1] as string;
    const start = m.index + m[0].length - 1 - inner.length;
    out.push({ kind: 'credential', start, end: start + inner.length });
    userinfoAt.add(start + inner.length);
  });

  each(ASSIGNMENT, text, (m) => {
    const name = m[2] as string;
    // A match that is not redacted gives its value back to the scan: the
    // value of `https:` is a whole URL, and its query string can carry an
    // assignment of its own.
    const resume = (): void => {
      ASSIGNMENT.lastIndex = m.index + (m[1] as string).length + name.length;
    };
    const cls = classifyName(name);
    if (cls === undefined) return resume();
    const quoted = m[4] ?? m[5];
    // A bare value can run into the bracket that closes the code around it.
    const bare = (m[6] ?? '').replace(/[)\]}]+$/, '');
    const value = quoted ?? bare;
    // Quotes and '=' are how code and config assign; ':' alone is also prose.
    const codeLike = quoted !== undefined || m[3] !== ':';
    // An unquoted value with a call in it is an expression, not a literal.
    const expression = quoted === undefined && value.includes('(');
    if (expression || !isSecretValue(value, cls, codeLike)) return resume();
    const trailing =
      quoted === undefined ? (m[6] ?? '').length - bare.length : 1;
    const end = m.index + m[0].length - trailing;
    out.push({ kind: 'credential', start: end - value.length, end });
  });

  each(ASSIGNMENT_ESCAPED, text, (m) => {
    const cls = classifyName(m[1] as string);
    const value = m[2] as string;
    if (cls === undefined || !isSecretValue(value, cls, true)) return;
    const end = m.index + m[0].length;
    out.push({ kind: 'credential', start: end - value.length, end });
  });

  each(SPOKEN_SECRET, text, (m) => {
    const value = m[2] as string;
    // In a sentence, "the secret is" introduces prose as often as a value,
    // so only the password words make a plain word a finding.
    const cls = /^p/i.test(m[1] as string) ? 'strong' : 'weak';
    if (!isSecretValue(value, cls, false)) return;
    const end = m.index + m[0].length;
    out.push({ kind: 'credential', start: end - value.length, end });
  });

  each(CLI_ATTACHED_BARE, text, (m) => {
    const value = m[1] as string;
    // -pedantic has no digit, -p8080:80 has no letter, -profile=x is a flag.
    if (!/[A-Za-z]/.test(value) || !/\d/.test(value) || value.includes('=')) {
      return;
    }
    const end = m.index + m[0].length;
    out.push({ kind: 'credential', start: end - value.length, end });
  });

  each(BEARER, text, (m) => {
    const value = m[1] as string;
    if (!looksSecret(value, 8)) return;
    const end = m.index + m[0].length;
    out.push({ kind: 'credential', start: end - value.length, end });
  });

  for (const re of [CLI_SECRET, CLI_USER, CLI_ATTACHED, NETRC, SQL_PASSWORD]) {
    each(re, text, (m) => {
      const value = m[1] as string;
      if (PLACEHOLDER.test(value) || PROSE_WORDS.has(value.toLowerCase())) {
        return;
      }
      const end = m.index + m[0].length;
      out.push({ kind: 'credential', start: end - value.length, end });
    });
  }

  return userinfoAt;
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

const EMAIL_LOCAL = /[A-Za-z0-9._%+-]/;
const EMAIL_DOMAIN_CHAR = /[A-Za-z0-9.-]/;
const EMAIL_DOMAIN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

/**
 * Addresses that documentation uses to mean "an address goes here": a
 * generic local part at a second-level domain RFC 2606 reserves for
 * examples. They identify nobody, so redacting them only damages docs.
 */
const PLACEHOLDER_EMAIL =
  /^(?:user|username|name|email|you|someone|yourname|your\.name|firstname\.lastname)@(?:example\.(?:com|org|net)|(?:your-?)?domain\.[a-z]+|[a-z0-9.-]+\.tld)$/i;

const SPELLED_EMAIL =
  /[A-Za-z0-9._%+-]{1,64}\s*(?:[[({]\s*at\s*[\])}]|\s+at\s+)\s*[A-Za-z0-9-]{1,63}(?:\s*(?:[[({]\s*dot\s*[\])}]|\s+dot\s+)\s*[A-Za-z0-9-]{1,63})+/gi;

function findEmails(
  text: string,
  out: Span[],
  userinfoAt: ReadonlySet<number>,
  unfolded: (start: number, end: number) => boolean,
): void {
  // Walk outward from each '@' instead of matching a pattern from the left:
  // a left-anchored local-part pattern is quadratic on a long token that
  // contains no '@' at all, such as a megabyte of base64.
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    if (userinfoAt.has(at)) continue;
    let start = at;
    while (
      start > 0 &&
      at - start < 64 &&
      EMAIL_LOCAL.test(text.charAt(start - 1))
    ) {
      start--;
    }
    while (start < at && text.charAt(start) === '.') start++;
    let end = at + 1;
    while (
      end < text.length &&
      end - at < 255 &&
      EMAIL_DOMAIN_CHAR.test(text.charAt(end))
    ) {
      end++;
    }
    while (end > at + 1 && /[.-]/.test(text.charAt(end - 1))) end--;
    if (start === at) continue;
    if (!EMAIL_DOMAIN.test(text.slice(at + 1, end))) continue;
    // A density suffix on an asset name, logo@2x.png, is not a mailbox.
    if (/^\d+x\./i.test(text.slice(at + 1, end))) continue;
    // The ssh form of a git remote, git@host:org/repo, is not a mailbox.
    if (text.slice(start, at) === 'git' && text.charAt(end) === ':') continue;
    // A placeholder is only exempt as written. One that needed folding to
    // look like a placeholder is an obfuscated address, not documentation.
    if (
      PLACEHOLDER_EMAIL.test(text.slice(start, end)) &&
      unfolded(start, end)
    ) {
      continue;
    }
    out.push({ kind: 'email', start, end });
  }

  each(SPELLED_EMAIL, text, (m) => {
    // The bare-word form needs a plausible top-level label to be an address
    // and not a sentence that happens to contain "at" and "dot".
    if (!/[[({]/.test(m[0]) && !/\bdot\s+[A-Za-z]{2,}$/i.test(m[0])) return;
    out.push({ kind: 'email', start: m.index, end: m.index + m[0].length });
  });
}

// ---------------------------------------------------------------------------
// IP addresses
// ---------------------------------------------------------------------------

const IPV4 =
  /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\w]|\.\d)/g;

/**
 * What precedes a dotted quad that is a version or an outline number: a
 * word saying so, a
 * `product/` prefix as in a user agent, or a `==` pin.
 */
const NUMBERING_CONTEXT =
  /(?:\b(?:version|versions|semver|release|released|build|tag|tagged|ver|rev|revision|firmware|kernel|patch|upgrade|upgraded|update|updated|section|sections|chapter|clause|figure|fig|table|step|item|rule|article|paragraph|appendix)\b(?:\s+to)?[\s:=#.]*|§\s*|[A-Za-z]\/|==\s*)$/i;

/** True for an IPv4 address that identifies no private host. */
function isPublicKnowledgeIpv4(o: ReadonlyArray<number>): boolean {
  const [a, b, c] = o as [number, number, number, number];
  if (a === 0 || a === 127 || a >= 224) return true;
  // RFC 5737 documentation ranges.
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

const IPV6_CANDIDATE = /(?<![\w:])[0-9A-Fa-f:]{3,39}(?![\w:])/g;

function isIpv6(candidate: string): boolean {
  if (candidate.includes(':::')) return false;
  const halves = candidate.split('::');
  if (halves.length > 2) return false;
  const groups = candidate.split(':').filter((group) => group !== '');
  if (groups.some((group) => group.length > 4)) return false;
  if (halves.length === 1) {
    return (
      groups.length === 8 &&
      !candidate.startsWith(':') &&
      !candidate.endsWith(':')
    );
  }
  // The compressed form is short enough to collide with a scoped name such
  // as ab::cd, so it must carry a digit somewhere to be an address.
  return groups.length >= 2 && groups.length <= 7 && /\d/.test(candidate);
}

function findIps(text: string, out: Span[]): void {
  each(IPV4, text, (m) => {
    const octets = [m[1], m[2], m[3], m[4]].map(Number);
    if (octets.some((octet) => octet > 255)) return;
    if (isPublicKnowledgeIpv4(octets)) return;
    const before = text.slice(Math.max(0, m.index - 24), m.index);
    if (NUMBERING_CONTEXT.test(before)) return;
    out.push({ kind: 'ip', start: m.index, end: m.index + m[0].length });
  });

  each(IPV6_CANDIDATE, text, (m) => {
    let candidate = m[0];
    // A sentence can end right after an address.
    if (candidate.endsWith(':') && !candidate.endsWith('::')) {
      candidate = candidate.slice(0, -1);
    }
    if (!isIpv6(candidate)) return;
    const lower = candidate.toLowerCase();
    // Loopback, unspecified, and the RFC 3849 documentation prefix.
    if (lower === '::1' || /^2001:0?db8(?::|$)/.test(lower)) return;
    out.push({ kind: 'ip', start: m.index, end: m.index + candidate.length });
  });
}

// ---------------------------------------------------------------------------
// Payment cards and IBANs
// ---------------------------------------------------------------------------

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** True when the leading digits and the length belong to a card network. */
function isCardShape(d: string): boolean {
  const n = d.length;
  const p2 = Number(d.slice(0, 2));
  const p3 = Number(d.slice(0, 3));
  const p4 = Number(d.slice(0, 4));
  if (d.startsWith('4')) return n === 13 || n === 16 || n === 19; // Visa
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return n === 16; // Mastercard
  if (p2 === 34 || p2 === 37) return n === 15; // American Express
  if (p4 === 6011 || p2 === 65 || (p3 >= 644 && p3 <= 649) || p2 === 62) {
    return n >= 16; // Discover, UnionPay
  }
  if (p4 >= 3528 && p4 <= 3589) return n >= 16; // JCB
  if (p2 === 36 || p2 === 38 || (p3 >= 300 && p3 <= 305)) return n >= 14; // Diners
  if (p2 === 50 || (p2 >= 56 && p2 <= 69)) return n >= 16; // Maestro
  return false;
}

function isCard(digits: string): boolean {
  return isCardShape(digits) && !/^(\d)\1+$/.test(digits) && luhn(digits);
}

const DIGIT_RUN = /(?<![\w.-])\d(?:[ -]?\d){11,40}(?!\w)/g;
// Dots are not accepted as a separator in general, because a decimal number
// would qualify. Four dotted groups of four is specific enough.
const DOTTED_CARD = /(?<![\w.])\d{4}\.\d{4}\.\d{4}\.\d{4}(?![\w.])/g;
const CARD_LENGTHS = [16, 15, 19, 14, 13, 18, 17] as const;

function findCards(text: string, out: Span[]): void {
  each(DOTTED_CARD, text, (m) => {
    if (!isCard(m[0].replace(/\./g, ''))) return;
    out.push({ kind: 'card', start: m.index, end: m.index + m[0].length });
  });

  each(DIGIT_RUN, text, (m) => {
    const run = m[0];
    /** Offset in `run` of each digit. */
    const at: number[] = [];
    for (let i = 0; i < run.length; i++) {
      if (run.charCodeAt(i) >= 48 && run.charCodeAt(i) <= 57) at.push(i);
    }
    const digits = at.map((i) => run.charAt(i)).join('');
    // A card may sit beside other numbers, such as an expiry, so try every
    // window that starts and ends on a group boundary.
    const startsGroup = (k: number) =>
      k === 0 || (at[k] as number) - (at[k - 1] as number) > 1;
    const endsGroup = (k: number) =>
      k === at.length - 1 || (at[k + 1] as number) - (at[k] as number) > 1;
    for (let k = 0; k < at.length; k++) {
      if (!startsGroup(k)) continue;
      for (const length of CARD_LENGTHS) {
        const last = k + length - 1;
        if (last >= at.length || !endsGroup(last)) continue;
        if (!isCard(digits.slice(k, last + 1))) continue;
        out.push({
          kind: 'card',
          start: m.index + (at[k] as number),
          end: m.index + (at[last] as number) + 1,
        });
        k = last;
        break;
      }
    }
  });
}

/** ISO 13616 lengths. A country not listed is accepted on its checksum. */
const IBAN_LENGTHS: Readonly<Record<string, number>> = {
  AT: 20,
  BE: 16,
  CH: 21,
  CZ: 24,
  DE: 22,
  DK: 18,
  EE: 20,
  ES: 24,
  FI: 18,
  FR: 27,
  GB: 22,
  GR: 27,
  HU: 28,
  IE: 22,
  IT: 27,
  LT: 20,
  LU: 20,
  LV: 21,
  NL: 18,
  NO: 15,
  PL: 28,
  PT: 25,
  RO: 24,
  SE: 24,
  SK: 24,
};

function isIban(iban: string): boolean {
  if (iban.length < 15 || iban.length > 34) return false;
  const expected = IBAN_LENGTHS[iban.slice(0, 2)];
  if (expected !== undefined && expected !== iban.length) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const value = parseInt(ch, 36);
    remainder =
      (value > 9 ? remainder * 100 + value : remainder * 10 + value) % 97;
  }
  return remainder === 1;
}

const IBAN_CANDIDATE =
  /(?<![A-Za-z0-9])[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]){11,34}(?![A-Za-z0-9])/g;

function findIbans(text: string, out: Span[]): void {
  each(IBAN_CANDIDATE, text, (m) => {
    // The candidate can swallow an uppercase word that follows the IBAN, so
    // shrink from the right, one group at a time, until the checksum holds.
    let candidate = m[0];
    for (;;) {
      if (isIban(candidate.replace(/[ -]/g, ''))) {
        out.push({
          kind: 'iban',
          start: m.index,
          end: m.index + candidate.length,
        });
        return;
      }
      const cut = Math.max(
        candidate.lastIndexOf(' '),
        candidate.lastIndexOf('-'),
      );
      if (cut < 15) return;
      candidate = candidate.slice(0, cut);
    }
  });
}

// ---------------------------------------------------------------------------
// National identifiers
// ---------------------------------------------------------------------------

const SSN = /(?<![\w-])(\d{3})-(\d{2})-(\d{4})(?![\w-])/g;
const SSN_IN_CONTEXT =
  /\b(?:ssn|social security(?: number| no\.?)?)\b[^0-9\n]{0,20}(\d{3}[ -]?\d{2}[ -]?\d{4})(?!\d)/gi;
const UK_NINO =
  /(?<![A-Za-z0-9])[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\d{2} ?\d{2} ?\d{2} ?[A-D](?![A-Za-z0-9])/g;
const DK_CPR = /(?<![\w-])(\d{2})(\d{2})\d{2}-\d{4}(?![\w-])/g;

/** The Social Security Administration never issued these. */
function isSsn(area: string, group: string, serial: string): boolean {
  const a = Number(area);
  return a !== 0 && a !== 666 && a < 900 && group !== '00' && serial !== '0000';
}

function findNationalIds(text: string, out: Span[]): void {
  each(SSN, text, (m) => {
    if (!isSsn(m[1] as string, m[2] as string, m[3] as string)) return;
    out.push({
      kind: 'national_id',
      start: m.index,
      end: m.index + m[0].length,
    });
  });
  each(SSN_IN_CONTEXT, text, (m) => {
    const value = m[1] as string;
    const d = value.replace(/[ -]/g, '');
    if (!isSsn(d.slice(0, 3), d.slice(3, 5), d.slice(5))) return;
    const end = m.index + m[0].length;
    out.push({ kind: 'national_id', start: end - value.length, end });
  });
  each(UK_NINO, text, (m) => {
    out.push({
      kind: 'national_id',
      start: m.index,
      end: m.index + m[0].length,
    });
  });
  each(DK_CPR, text, (m) => {
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (day < 1 || day > 31 || month < 1 || month > 12) return;
    out.push({
      kind: 'national_id',
      start: m.index,
      end: m.index + m[0].length,
    });
  });
}

// ---------------------------------------------------------------------------
// Phone numbers
// ---------------------------------------------------------------------------

const PHONE_INTERNATIONAL =
  /(?<![\w+])\+\d{1,3}(?:[ .-]?\(?\d{1,4}\)?){1,6}(?!\w)/g;
const PHONE_NANP =
  /(?<![\w.+-])(?:1[ .-])?(?:\((\d{3})\) ?|(\d{3})[ .-])(\d{3})[ .-]\d{4}(?![\w-]|\.\d)/g;
// UK mobile numbers are recognizable without a cue: 07xxx xxx xxx.
const PHONE_UK_MOBILE = /(?<![\w.+-])07\d{3}[ -]\d{3}[ -]?\d{3}(?![\w-])/g;
const PHONE_IN_CONTEXT =
  /\b(?:phone|tel|telephone|mobile|cell|fax|call|ring|dial|sms|whatsapp)\b[^\d\n+]{0,15}(\(?0\d{1,4}\)?(?:[ .-]?\d{2,4}){2,4}|[2-9]\d{2}[2-9]\d{6})(?!\d)/gi;

function findPhones(text: string, out: Span[]): void {
  each(PHONE_INTERNATIONAL, text, (m) => {
    const count = m[0].replace(/\D/g, '').length;
    if (count < 8 || count > 15) return;
    out.push({ kind: 'phone', start: m.index, end: m.index + m[0].length });
  });
  each(PHONE_NANP, text, (m) => {
    // North American numbering plan: neither the area code nor the exchange
    // starts with 0 or 1, which also rules out 000-000-0000 style fillers.
    const area = (m[1] ?? m[2]) as string;
    const exchange = m[3] as string;
    if (!/^[2-9]/.test(area) || !/^[2-9]/.test(exchange)) return;
    out.push({ kind: 'phone', start: m.index, end: m.index + m[0].length });
  });
  each(PHONE_UK_MOBILE, text, (m) => {
    out.push({ kind: 'phone', start: m.index, end: m.index + m[0].length });
  });
  each(PHONE_IN_CONTEXT, text, (m) => {
    const value = m[1] as string;
    const count = value.replace(/\D/g, '').length;
    if (count < 9 || count > 12) return;
    const end = m.index + m[0].length;
    out.push({ kind: 'phone', start: end - value.length, end });
  });
}

// ---------------------------------------------------------------------------
// Obfuscation: split and encoded values
// ---------------------------------------------------------------------------

// piece + piece + piece, each optionally quoted.
const CONCATENATION =
  /(?<![\w"'.])["']?[A-Za-z0-9_.-]{2,80}["']?(?:(?:\s*\+\s*|(?<=["'])\s+(?=["']))["']?[A-Za-z0-9_.-]{1,80}["']?){1,8}/g;

function findSplitKeys(text: string, out: Span[]): void {
  each(CONCATENATION, text, (m) => {
    const joined = m[0].replace(/["'\s+]/g, '');
    const found: Span[] = [];
    findVendorKeys(joined, found);
    each(JWT, joined, () => found.push({ kind: 'jwt', start: 0, end: 0 }));
    if (found.length === 0) return;
    out.push({ kind: 'api_key', start: m.index, end: m.index + m[0].length });
  });
}

const BASE64_TOKEN =
  /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/_-]{16,4096}={0,2}(?![A-Za-z0-9+/=_-])/g;
const HEX_TOKEN = /(?<![A-Za-z0-9])(?:[0-9a-fA-F]{2}){12,2048}(?![A-Za-z0-9])/g;
// A value typed one character at a time: "4 1 2 - 5 5 - 8 1 9 2".
const SPACED_OUT = /(?<!\S)\S(?: \S){7,200}(?!\S)/g;
const PERCENT_ESCAPE = /%[0-9A-Fa-f]{2}/g;
const HTML_REFERENCE = /&#(?:x([0-9A-Fa-f]{2,6})|(\d{2,7}));/g;
// A second instance for decoding: String.prototype.replace resets lastIndex,
// and doing that to the pattern the scan is iterating restarts the scan.
const HTML_REFERENCE_DECODE = new RegExp(HTML_REFERENCE.source, 'g');
const HTML_REFERENCE_REACH = 256;
const PERCENT_TOKEN_END = /[\s"'<>]/;
/** How far a percent-encoded token is followed outward from an escape. */
const PERCENT_TOKEN_REACH = 2048;

/** True when decoded bytes read as text, which a hash or a random id never does. */
function isPrintable(decoded: string): boolean {
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code > 0x7e
    ) {
      return false;
    }
  }
  return true;
}

function findEncoded(
  text: string,
  out: Span[],
  hides: (decoded: string) => boolean,
): void {
  each(BASE64_TOKEN, text, (m) => {
    const token = m[0];
    // Hex and plain words also fit the base64 alphabet.
    if (
      /^[0-9a-fA-F]+$/.test(token) ||
      /^[A-Za-z]+$/.test(token) ||
      /^\d+$/.test(token)
    )
      return;
    const decoded = Buffer.from(token, 'base64').toString('latin1');
    if (isPrintable(decoded) && hides(decoded)) {
      out.push({
        kind: 'encoded',
        start: m.index,
        end: m.index + token.length,
      });
    }
  });
  each(HEX_TOKEN, text, (m) => {
    const decoded = Buffer.from(m[0], 'hex').toString('latin1');
    if (isPrintable(decoded) && hides(decoded)) {
      out.push({ kind: 'encoded', start: m.index, end: m.index + m[0].length });
    }
  });
  each(SPACED_OUT, text, (m) => {
    if (hides(m[0].replace(/ /g, ''))) {
      out.push({ kind: 'encoded', start: m.index, end: m.index + m[0].length });
    }
  });

  // Walk outward from each escape, for the same reason the email detector
  // walks outward from each '@': a pattern anchored at the token start is
  // quadratic on a long token that contains no escape at all.
  let scannedTo = 0;
  each(PERCENT_ESCAPE, text, (m) => {
    if (m.index < scannedTo) return;
    let start = m.index;
    const floor = Math.max(scannedTo, m.index - PERCENT_TOKEN_REACH);
    while (start > floor && !PERCENT_TOKEN_END.test(text.charAt(start - 1))) {
      start--;
    }
    let end = m.index + m[0].length;
    const ceiling = Math.min(text.length, end + PERCENT_TOKEN_REACH);
    while (end < ceiling && !PERCENT_TOKEN_END.test(text.charAt(end))) end++;
    scannedTo = end;
    const token = text.slice(start, end);
    let decoded: string;
    try {
      decoded = decodeURIComponent(token);
    } catch {
      return;
    }
    // Only what the encoding hid counts: a secret visible in the token as
    // written is already reported by its own detector, more precisely.
    if (hides(decoded) && !hides(token)) {
      out.push({ kind: 'encoded', start, end });
    }
  });
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/**
 * Spans whose digits belong to an identifier with a fixed, public format.
 * The shape detectors (cards, phones, national ids, IPs, IBANs) skip
 * anything inside one, so a UUID is never half-redacted as a phone number.
 */
const STRUCTURED: ReadonlyArray<RegExp> = [
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g,
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g,
];

/**
 * A token written with HTML character references, as in
 * `name&#64;host&#46;tld`. The token around each reference is decoded and
 * scanned, walking outward from the reference so the cost stays linear.
 */
function findHtmlReferences(
  text: string,
  out: Span[],
  hasFinding: (decoded: string) => boolean,
): void {
  let doneTo = 0;
  each(HTML_REFERENCE, text, (m) => {
    if (m.index < doneTo) return;
    let start = m.index;
    const floor = Math.max(doneTo, m.index - HTML_REFERENCE_REACH);
    while (
      start > floor &&
      !PERCENT_TOKEN_END.test(text[start - 1] as string)
    ) {
      start--;
    }
    let end = m.index + m[0].length;
    const ceiling = Math.min(text.length, end + HTML_REFERENCE_REACH);
    while (end < ceiling && !PERCENT_TOKEN_END.test(text[end] as string)) {
      end++;
    }
    doneTo = end;
    const decoded = text
      .slice(start, end)
      .replace(HTML_REFERENCE_DECODE, (_all, hex?: string, dec?: string) => {
        const code = hex === undefined ? Number(dec) : parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : '';
      });
    if (hasFinding(decoded)) out.push({ kind: 'encoded', start, end });
  });
}

/**
 * Runs every detector over already-folded text. `depth` stops an encoded
 * value from being decoded more than once.
 */
function scan(
  text: string,
  depth: number,
  unfolded: (start: number, end: number) => boolean,
): Span[] {
  const spans: Span[] = [];

  each(PRIVATE_KEY, text, (m) => {
    spans.push({
      kind: 'private_key',
      start: m.index,
      end: m.index + m[0].length,
    });
  });
  each(JWT, text, (m) => {
    spans.push({ kind: 'jwt', start: m.index, end: m.index + m[0].length });
  });
  findVendorKeys(text, spans);
  const userinfoAt = findCredentials(text, spans);
  findEmails(text, spans, userinfoAt, unfolded);
  findSplitKeys(text, spans);

  const shapes: Span[] = [];
  findIps(text, shapes);
  findCards(text, shapes);
  findIbans(text, shapes);
  findNationalIds(text, shapes);
  findPhones(text, shapes);

  const structured: Span[] = [];
  for (const re of STRUCTURED) {
    each(re, text, (m) => {
      structured.push({
        kind: 'custom',
        start: m.index,
        end: m.index + m[0].length,
      });
    });
  }
  for (const shape of shapes) {
    const inside = structured.some(
      (s) => shape.start < s.end && s.start < shape.end,
    );
    if (!inside) spans.push(shape);
  }

  if (depth === 0) {
    const whole = () => true;
    findEncoded(text, spans, (decoded) => scan(decoded, 1, whole).length > 0);
    findHtmlReferences(
      text,
      spans,
      (decoded) => scan(decoded, 1, whole).length > 0,
    );
  }
  return spans;
}

/** Sorts spans and merges any that overlap, keeping the earliest kind. */
function merge(spans: Span[]): Span[] {
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start < last.end) {
      if (span.end > last.end) last.end = span.end;
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

/**
 * Finds private data in `text`.
 *
 * Returns non-overlapping findings in ascending order, as offsets into
 * `text` itself. Detection is pure and synchronous: no I/O, no model, no
 * network, and the same input always yields the same findings.
 *
 * Shape alone is rarely trusted. A card number must pass the Luhn check and
 * carry a real network prefix, an IBAN must pass its mod-97 checksum, an IP
 * address in a documentation range or after a version keyword is left
 * alone. The aim is that a hash, a UUID, a timestamp, or a version number
 * survives, because a guard that destroys harmless text gets turned off.
 */
export function detect(text: string, options: DetectOptions = {}): Finding[] {
  const folded = fold(text);
  const { map } = folded;
  const t = folded.text;
  const unfolded = (start: number, end: number): boolean =>
    !folded.changed ||
    text.slice(map[start], (map[end - 1] as number) + 1) ===
      t.slice(start, end);

  const spans = scan(t, 0, unfolded);

  for (const pattern of options.extraPatterns ?? []) {
    const flags = pattern.flags.includes('g')
      ? pattern.flags
      : pattern.flags + 'g';
    each(new RegExp(pattern.source, flags), t, (m) => {
      spans.push({
        kind: 'custom',
        start: m.index,
        end: m.index + m[0].length,
      });
    });
  }

  const kinds =
    options.kinds === undefined ? undefined : new Set(options.kinds);
  const wanted =
    kinds === undefined ? spans : spans.filter((span) => kinds.has(span.kind));

  return merge(wanted).map((span) => ({
    kind: span.kind,
    start: map[span.start] as number,
    end: (map[span.end - 1] as number) + 1,
  }));
}

/** Options for {@link redact} and {@link redactValue}. */
export interface RedactOptions extends DetectOptions {
  /**
   * Builds the text that replaces a finding. Default:
   * `[REDACTED:<KIND>]`, for example `[REDACTED:EMAIL]`.
   */
  readonly replacement?: (kind: FindingKind) => string;
}

const defaultReplacement = (kind: FindingKind): string =>
  `[REDACTED:${kind.toUpperCase()}]`;

/** Returns `text` with every finding replaced. */
export function redact(text: string, options: RedactOptions = {}): string {
  const findings = detect(text, options);
  if (findings.length === 0) return text;
  const replacement = options.replacement ?? defaultReplacement;
  let out = '';
  let cursor = 0;
  for (const finding of findings) {
    out += text.slice(cursor, finding.start) + replacement(finding.kind);
    cursor = finding.end;
  }
  return out + text.slice(cursor);
}

/** The outcome of {@link redactValue}. */
export interface RedactedValue {
  /** The redacted copy. The input is never mutated. */
  readonly value: unknown;
  /** How many findings were replaced, across every string in the value. */
  readonly findings: number;
}

/**
 * Redacts every string inside a JSON-like value: strings, array elements,
 * and object property values, at any depth.
 *
 * A number is checked through its decimal text and replaced by the
 * redaction string when it matches, because a card number is as often sent
 * as a number as it is as a string. Property names are left as they are.
 * `skip` names top-level properties to leave untouched, which is how the
 * egress guard keeps a destination address intact while scanning the rest.
 */
export function redactValue(
  value: unknown,
  options: RedactOptions = {},
  skip: ReadonlyArray<string> = [],
): RedactedValue {
  let findings = 0;
  const visit = (node: unknown, top: boolean): unknown => {
    if (typeof node === 'string' || typeof node === 'number') {
      const text = String(node);
      const count = detect(text, options).length;
      if (count === 0) return node;
      findings += count;
      return redact(text, options);
    }
    if (Array.isArray(node)) return node.map((item) => visit(item, false));
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(
        Object.entries(node).map(([key, child]) => [
          key,
          top && skip.includes(key) ? child : visit(child, false),
        ]),
      );
    }
    return node;
  };
  return { value: visit(value, true), findings };
}
