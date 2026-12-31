import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Domain labels. Each digest names the use it was made for, so a value made
// for one use never verifies for another. The labels are part of the trail
// format: changing one is a new format, which needs a new prefix.

/** The unkeyed hash chain. */
export const LABEL_H = 'mcpose-hold/t1/h';
/** The keyed chain. */
export const LABEL_M = 'mcpose-hold/t1/m';
/** The signature on the last record of a commit. */
export const LABEL_SEAL = 'mcpose-hold/t1/seal';
/** The commitment to a hidden payload. */
export const LABEL_PAYLOAD = 'mcpose-hold/t1/payload';
/** The authorization digest. */
export const LABEL_AUTHZ = 'mcpose-hold/t1/authz';
/** The intent key. */
export const LABEL_INTENT = 'mcpose-hold/t1/intent';
/** The limit tag. */
export const LABEL_LIMIT = 'mcpose-hold/t1/limit';
/** The key id. */
export const LABEL_KEYID = 'mcpose-hold/t1/keyid';

/** The label that derives the subkey `name` from the secret. */
export function subkeyLabel(name: string): string {
  return `mcpose-hold/t1/key/${name}`;
}

/** SHA-256 of the UTF-8 bytes of `value`, in lowercase hex. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** HMAC-SHA-256 of the UTF-8 bytes of `value`, in lowercase hex. */
export function hmacHex(key: Uint8Array, value: string): string {
  return createHmac('sha256', key).update(value).digest('hex');
}

const CANONICAL_HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * Compares a stored hex string with the expected one in constant time.
 * The stored string must be lowercase hex of even length: Node's decoder
 * stops at the first character it cannot read, so without this check a
 * string with something appended would compare equal.
 */
export function hexEqual(stored: string, expected: string): boolean {
  if (!CANONICAL_HEX.test(stored)) return false;
  const a = Buffer.from(stored, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
