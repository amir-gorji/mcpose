/**
 * An independent check of an exported hold trail (format `t1`).
 *
 * Written from ADR-0026 alone, with the canonical serialization rule of
 * ADR-0004. It deliberately shares no code with the package, so that a mistake
 * in one of the two shows up as a disagreement. Do not import from the package
 * here, and do not import this file there.
 */
import {
  createHash,
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify,
} from 'node:crypto';

export interface IndependentResult {
  ok: boolean;
  /** The last sequence number, or the position at which the check failed. */
  seq: number;
  /** Empty when `ok`. */
  reason: string;
}

/** The kinds of ADR-0026. An unknown kind fails, as its evolution rule says. */
const KINDS: readonly unknown[] = [
  'genesis',
  'policy',
  'start',
  'read',
  'refusal',
  'hold',
  'approval',
  'void',
  'intent',
  'outcome',
  'resolution',
  'carried',
  'late-answer',
  'conflict',
];

/** Canonical JSON: sorted keys, no whitespace, an error where none exists. */
export function canonical(value: unknown): string {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${Array.from(value, canonical).join(',')}]`;
  }
  if (typeof value === 'object') {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      // Comparing strings with < compares UTF-16 code units.
      const members = Object.entries(value)
        .filter(([, member]) => member !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`);
      return `{${members.join(',')}}`;
    }
  }
  throw new Error('a value has no canonical form');
}

export function hPreimage(prev: string, body: unknown): string {
  return canonical({ d: 'mcpose-hold/t1/h', prev, body });
}

export function mPreimage(prev: string, body: unknown): string {
  return canonical({ d: 'mcpose-hold/t1/m', prev, body });
}

export function sealPreimage(ledger: string, seq: number, h: string): string {
  return canonical({ d: 'mcpose-hold/t1/seal', ledger, seq, h });
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hmacHex(key: Uint8Array, text: string): string {
  return createHmac('sha256', key).update(text, 'utf8').digest('hex');
}

/** A subkey is the raw HMAC of its label under the secret. */
export function deriveSubkey(
  secret: Uint8Array,
  name: 'chain' | 'intent' | 'limit',
): Uint8Array {
  const label = `mcpose-hold/t1/key/${name}`;
  return createHmac('sha256', secret).update(label, 'utf8').digest();
}

export function keyIdOf(secret: Uint8Array): string {
  return hmacHex(secret, 'mcpose-hold/t1/keyid');
}

interface Line {
  body: { [field: string]: unknown };
  h: string;
  m: string;
  seal: string | undefined;
  seq: unknown;
}

function need(condition: boolean, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

function isObject(value: unknown): value is { [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function same(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function parseLine(line: string): Line {
  const value: unknown = JSON.parse(line);
  need(canonical(value) === line, 'the line is not in canonical form');
  need(isObject(value), 'the line is not a record');
  const { body, h, m, seal, seq, ...rest } = value;
  need(Object.keys(rest).length === 0, 'the record has an unknown member');
  need(isObject(body), 'body is not an object');
  need(typeof h === 'string', 'h is not a string');
  need(typeof m === 'string', 'm is not a string');
  need(seal === undefined || typeof seal === 'string', 'seal is not a string');
  return { body, h, m, seal, seq };
}

/** Checks an exported trail. It never throws. */
export function independentCheck(
  text: string,
  keys: { publicKey: string; secret?: Uint8Array },
): IndependentResult {
  let at = 0;
  try {
    // createPublicKey would also take a private key or a certificate.
    need(
      keys.publicKey.trimStart().startsWith('-----BEGIN PUBLIC KEY-----'),
      'the public key is not an SPKI PEM',
    );
    const publicKey = createPublicKey(keys.publicKey);
    need(publicKey.asymmetricKeyType === 'ed25519', 'the key is not Ed25519');
    const der = publicKey.export({ type: 'spki', format: 'der' });
    const { secret } = keys;
    const chainKey = secret && deriveSubkey(secret, 'chain');

    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    need(lines.length > 0, 'the trail has no genesis record');

    let ledger = '';
    let prevH = '';
    let prevM = '';
    let sealed = false;
    for (const [index, line] of lines.entries()) {
      at = index;
      const { body, h, m, seal, seq } = parseLine(line);
      need(seq === index, 'seq is not dense from 0');
      need(body['seq'] === index, 'body.seq differs from seq');
      if (index === 0) {
        need(body['kind'] === 'genesis', 'the first record is not genesis');
        need(body['format'] === 't1', 'the format is not t1');
        need(
          same(body['publicKeyFingerprint'], sha256Hex(der)),
          'publicKeyFingerprint does not match the public key',
        );
        need(
          !secret || same(body['keyId'], keyIdOf(secret)),
          'keyId does not match the secret',
        );
        need(typeof body['ledger'] === 'string', 'the ledger id is missing');
        ledger = body['ledger'];
      }
      need(KINDS.includes(body['kind']), 'the kind is unknown');
      need(body['ledger'] === ledger, 'the ledger id differs from genesis');
      need(same(h, sha256Hex(hPreimage(prevH, body))), 'h does not match');
      need(
        !chainKey || same(m, hmacHex(chainKey, mPreimage(prevM, body))),
        'm does not match',
      );
      if (seal !== undefined) {
        const bytes = Buffer.from(seal, 'base64');
        need(
          bytes.length === 64 && bytes.toString('base64') === seal,
          'the seal is not 64 bytes in standard base64',
        );
        const signed = Buffer.from(sealPreimage(ledger, index, h), 'utf8');
        need(verify(null, signed, publicKey, bytes), 'the seal is not valid');
      }
      prevH = h;
      prevM = m;
      sealed = seal !== undefined;
    }
    need(sealed, 'the last record has no seal');
    return { ok: true, seq: at, reason: '' };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, seq: at, reason: reason || 'the check failed' };
  }
}
