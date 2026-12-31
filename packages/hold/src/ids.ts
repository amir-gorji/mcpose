import { randomBytes } from 'node:crypto';

/** Without I, L, O and U, so that a person can read an id out loud. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const digits = (length: number): string =>
  Array.from(randomBytes(length), (byte) => ALPHABET[byte & 31]).join('');

/** A new id with 80 random bits, such as `a-7Q2M...` for an action. */
export function randomId(prefix: 'a' | 'w'): string {
  return `${prefix}-${digits(16)}`;
}

/** A new id of a hold with 60 random bits, such as `H-7F3K-Q2WN-8D0C`. */
export function randomHoldId(): string {
  return `H-${digits(4)}-${digits(4)}-${digits(4)}`;
}
